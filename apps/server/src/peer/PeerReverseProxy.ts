// A linked environment is reachable through this one at `/proxy/env/<environmentId>/*`. The Hub
// answers those paths itself, before Effect's handlers: it is a transparent pipe to the peer, so
// streamed bodies and WebSocket upgrades pass through untouched.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeStream from "node:stream";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import { joinBasePathname } from "@t3tools/shared/proxyBasePath";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { DESKTOP_RENDERER_ORIGINS } from "../httpCors.ts";
import { allowLongUpload } from "../httpResponseErrorGuard.ts";
import {
  HUB_EXTENSION_PATH_PREFIX,
  isHubSshMcpSubpath,
  disposeBuiltinSshBroker,
  serveHubExtensionRequest,
  serveHubSshMcpRequest,
} from "./HubExtensions.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** Where a linked environment is reached through this one. */
const PEER_PROXY_PATH_PREFIX = "/proxy/env/";

const ENABLED_PROBE_PATH = `${PEER_PROXY_PATH_PREFIX}_enabled`;
const DESKTOP_SSH_PREFIX = `${HUB_EXTENSION_PATH_PREFIX}ssh/`;
const DESCRIPTOR_PATH = "/.well-known/t3/environment";

/** A resolved peer origin is reused for a moment, so one page load does not probe per request. */
const PEER_ORIGIN_TTL_MS = 15_000;
const PEER_RESOLVE_TIMEOUT = "5 seconds";
const UPSTREAM_TIMEOUT_MS = 30_000;
const MAX_DESCRIPTOR_BYTES = 64 * 1024;

/** Assets the peer signs in the URL itself, so a browser without its Hub cookie can still fetch them. */
const SIGNED_ASSET_PATH = /^\/api\/assets\/[^/]+\/.+/u;

/** Uploads whose body can outlast Node's request timeout on a slow link. */
const LONG_UPLOAD_PATH_PREFIXES: ReadonlyArray<string> = [
  "/api/attachments/upload/",
  "/api/preview-stream/upload",
  "/api/voice/transcribe",
  "/api/voice/cloud/",
];

/** The Hub's session cookie and this connection's framing belong to the Hub, not to the peer. */
const HUB_ONLY_REQUEST_HEADERS: ReadonlyArray<string> = [
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "proxy-connection",
  // The Hub's own reverse proxy describes this browser's connection to the Hub, not the peer's.
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "cf-ray",
];

const HOP_BY_HOP_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "set-cookie",
  "transfer-encoding",
]);

/** What the Hub's browser-origin check reads. The peer's own credentials are not part of it. */
const HUB_SESSION_HEADERS: ReadonlyArray<string> = [
  "cookie",
  "host",
  "origin",
  "referer",
  "sec-fetch-site",
  "x-forwarded-host",
  "x-forwarded-proto",
];

const JSON_RESPONSE_HEADERS: NodeHttp.OutgoingHttpHeaders = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

/** What a `/proxy/env/*` URL means once its path is read; `null` leaves the request to T3 Code. */
export type PeerProxyTarget =
  | { readonly kind: "probe" }
  | { readonly kind: "loop" }
  | { readonly kind: "hub"; readonly subpath: string }
  | {
      readonly kind: "proxy";
      readonly environmentId: EnvironmentId;
      readonly upstreamPath: string;
    };

/** What the proxy needs from the Effect services it cannot reach from a raw Node listener. */
export interface PeerReverseProxyRuntime {
  /** Where the Hub keeps the state its own extensions share; absent leaves `/proxy/hub/*` off. */
  readonly baseDir?: string | undefined;
  /** Whether a request carries this Hub's browser session, ignoring the peer's credentials. */
  readonly authenticateCookie: (request: NodeHttp.IncomingMessage) => Promise<boolean>;
  /** The Hub session's scopes, or null when the request is not a Hub browser session. */
  readonly authenticateHubSession?: (
    request: NodeHttp.IncomingMessage,
  ) => Promise<ReadonlySet<AuthEnvironmentScope> | null>;
  /** An origin that answered as the linked environment, or `null` when none did. */
  readonly resolvePeerOrigin: (environmentId: EnvironmentId) => Promise<string | null>;
}

/** The Effect services, handed to the raw Node listener once the layers are built. */
export interface PeerReverseProxyBridge {
  readonly setRuntime: (runtime: PeerReverseProxyRuntime) => void;
  readonly clearRuntime: () => void;
  readonly getRuntime: () => PeerReverseProxyRuntime | null;
}

export function createPeerReverseProxyBridge(): PeerReverseProxyBridge {
  let runtime: PeerReverseProxyRuntime | null = null;
  return {
    setRuntime: (next) => {
      runtime = next;
    },
    clearRuntime: () => {
      runtime = null;
    },
    getRuntime: () => runtime,
  };
}

function isPeerReverseProxyEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.T3CODE_PEER_PROXY === "1" || env.T3CODE_PEER_PROXY === "true";
}

/** Link-local (IMDS) and unspecified peers are never a linked environment, private range or not. */
const isUnroutablePeerHost = (hostname: string): boolean => {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (normalized === "::") return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\./u.exec(normalized);
  if (ipv4 !== null) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    return first === 0 || (first === 169 && second === 254);
  }
  const firstHextet = normalized.split(":", 1)[0] ?? "";
  if (!/^[0-9a-f]{1,4}$/u.test(firstHextet)) return false;
  return (Number.parseInt(firstHextet, 16) & 0xffc0) === 0xfe80;
};

/** Plain http to a private address is a development shortcut, never a default. */
export function allowsPrivateHttpPeerLink(
  hostname: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const enabled =
    isPeerReverseProxyEnabled(env) ||
    env.T3CODE_ALLOW_PRIVATE_HTTP_PEER_LINKS === "1" ||
    env.T3CODE_ALLOW_PRIVATE_HTTP_PEER_LINKS === "true";
  return enabled && isPrivateNetworkHost(hostname) && !isUnroutablePeerHost(hostname);
}

/**
 * Reads a request path the proxy owns. An environment id that could address another path, and a
 * target that is itself a proxy path, are refused rather than forwarded.
 */
export function parsePeerProxyRequestUrl(rawUrl: string): PeerProxyTarget | null {
  const queryIndex = rawUrl.indexOf("?");
  const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : rawUrl.slice(queryIndex);
  if (pathname === ENABLED_PROBE_PATH) return { kind: "probe" };
  if (pathname.startsWith(HUB_EXTENSION_PATH_PREFIX)) {
    const remainder = pathname.slice(HUB_EXTENSION_PATH_PREFIX.length);
    // A path starting with "//" resolves to another host entirely.
    if (remainder.startsWith("/")) return null;
    return { kind: "hub", subpath: `/${remainder}${search}` };
  }
  if (!pathname.startsWith(PEER_PROXY_PATH_PREFIX)) return null;
  const remainder = pathname.slice(PEER_PROXY_PATH_PREFIX.length);
  const slashIndex = remainder.indexOf("/");
  const encodedId = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  const rest = slashIndex === -1 ? "" : remainder.slice(slashIndex);
  if (encodedId === "") return null;
  // A path starting with "//" resolves to another host entirely.
  if (rest.startsWith("//")) return null;
  // WHATWG URL treats a backslash as a slash, so it would also resolve to another host.
  if (rest.includes("\\")) return null;
  let environmentId: string;
  try {
    environmentId = decodeURIComponent(encodedId);
  } catch {
    return null;
  }
  if (environmentId === "" || environmentId.includes("/") || environmentId.includes("..")) {
    return null;
  }
  const upstreamPath = `${rest === "" ? "/" : rest}${search}`;
  if (upstreamPath.startsWith(PEER_PROXY_PATH_PREFIX)) return { kind: "loop" };
  return { kind: "proxy", environmentId: EnvironmentId.make(environmentId), upstreamPath };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const respondJson = (
  response: NodeHttp.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: NodeHttp.OutgoingHttpHeaders = {},
) => {
  if (response.headersSent || response.writableEnded) return;
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    ...JSON_RESPONSE_HEADERS,
    ...extraHeaders,
    "content-length": String(Buffer.byteLength(payload)),
  });
  response.end(payload);
};

const rejectUpgrade = (socket: NodeStream.Duplex, statusCode: number, statusMessage: string) => {
  if (socket.destroyed || socket.writableEnded) return;
  socket.end(
    `HTTP/1.1 ${statusCode} ${statusMessage}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
};

const handshake = (
  statusCode: number,
  statusMessage: string,
  rawHeaders: ReadonlyArray<string>,
  close: boolean = false,
): string => {
  const lines = [`HTTP/1.1 ${statusCode} ${statusMessage}`];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? "").toLowerCase();
    if (name === "set-cookie") continue;
    if (close && (name === "connection" || name === "keep-alive" || name === "transfer-encoding")) {
      continue;
    }
    lines.push(`${rawHeaders[index]}: ${rawHeaders[index + 1]}`);
  }
  if (close) lines.push("Connection: close");
  return `${lines.join("\r\n")}\r\n\r\n`;
};

/**
 * A peer that can renew access tokens expects a DPoP proof minted for its own paths, which the
 * browser cannot produce behind this prefix. Without the flag it renews the way it does anywhere.
 */
const disableAccessTokenRenewal = (text: string): string => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isRecord(parsed)) return text;
  const capabilities = parsed["capabilities"];
  if (!isRecord(capabilities)) return text;
  capabilities["accessTokenRenewal"] = false;
  return JSON.stringify(parsed);
};

/**
 * Keeps a peer redirect inside this Hub: a path the peer serves itself, or a URL under the peer's
 * own origin, is served back under `/proxy/env/<environmentId>`. Another origin stays untouched,
 * as OAuth callbacks and other external hops must.
 */
const rewritePeerRedirect = (
  location: string,
  origin: string,
  environmentId: EnvironmentId,
): string | null => {
  const base = new URL(origin);
  const underProxy = (target: URL): string => {
    const basePathname = `${PEER_PROXY_PATH_PREFIX}${encodeURIComponent(environmentId)}`;
    return `${joinBasePathname(basePathname, target.pathname)}${target.search}${target.hash}`;
  };
  if (location.startsWith("/") && !location.startsWith("//")) {
    return underProxy(new URL(location, base));
  }
  let target: URL;
  try {
    target = new URL(location);
  } catch {
    return null;
  }
  return target.origin === base.origin ? underProxy(target) : null;
};

const pipeThrough = (
  upstream: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  origin: string,
  environmentId: EnvironmentId,
) => {
  if (response.headersSent || response.writableEnded) {
    upstream.destroy();
    return;
  }
  const headers: NodeHttp.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(name) || value === undefined) continue;
    headers[name] = value;
  }
  const statusCode = upstream.statusCode ?? 502;
  const location = upstream.headers["location"];
  if (statusCode >= 300 && statusCode < 400 && typeof location === "string") {
    const rewritten = rewritePeerRedirect(location, origin, environmentId);
    if (rewritten !== null) headers["location"] = rewritten;
  }
  response.writeHead(statusCode, headers);
  upstream.on("error", () => response.destroy());
  upstream.pipe(response);
};

const rewriteDescriptor = (
  upstream: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  origin: string,
  environmentId: EnvironmentId,
) => {
  const contentType = upstream.headers["content-type"] ?? "";
  const contentEncoding = upstream.headers["content-encoding"];
  if (
    upstream.statusCode !== 200 ||
    !contentType.includes("application/json") ||
    (contentEncoding !== undefined &&
      contentEncoding.trim() !== "" &&
      contentEncoding.trim().toLowerCase() !== "identity")
  ) {
    pipeThrough(upstream, response, origin, environmentId);
    return;
  }
  const chunks: Array<Buffer> = [];
  let totalBytes = 0;
  let overflowed = false;
  upstream.on("error", () => response.destroy());
  upstream.on("data", (chunk: Buffer) => {
    if (overflowed) return;
    totalBytes += chunk.byteLength;
    if (totalBytes > MAX_DESCRIPTOR_BYTES) {
      overflowed = true;
      chunks.length = 0;
      upstream.destroy();
      respondJson(response, 502, { error: "That environment's descriptor is too large." });
      return;
    }
    chunks.push(chunk);
  });
  upstream.on("end", () => {
    if (overflowed) return;
    const body = disableAccessTokenRenewal(Buffer.concat(chunks).toString("utf8"));
    if (response.headersSent || response.writableEnded) return;
    response.writeHead(200, {
      "content-type": contentType,
      "content-length": String(Buffer.byteLength(body)),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(body);
  });
};

const forwardHttp = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  origin: string,
  environmentId: EnvironmentId,
  upstreamPath: string,
): void => {
  const headers: NodeHttp.OutgoingHttpHeaders = { ...request.headers };
  for (const name of HUB_ONLY_REQUEST_HEADERS) delete headers[name];
  const pathname = upstreamPath.split("?")[0] ?? "/";
  const rewritesDescriptor = pathname === DESCRIPTOR_PATH;
  // The descriptor is read here, so the peer must send it uncompressed.
  if (rewritesDescriptor) headers["accept-encoding"] = "identity";
  const url = new URL(upstreamPath, origin);
  if (url.origin !== new URL(origin).origin || url.pathname.startsWith(PEER_PROXY_PATH_PREFIX)) {
    respondJson(response, 400, { error: "That peer proxy path is not allowed." });
    return;
  }
  if (
    request.method === "POST" &&
    LONG_UPLOAD_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  ) {
    allowLongUpload(request);
  }
  const transport = url.protocol === "https:" ? NodeHttps : NodeHttp;
  let releaseConnectionPhase = (): void => {};
  const upstream = transport.request(url, { method: request.method, headers }, (message) => {
    releaseConnectionPhase();
    if (rewritesDescriptor) {
      rewriteDescriptor(message, response, origin, environmentId);
      return;
    }
    pipeThrough(message, response, origin, environmentId);
  });
  // Only the handshake is guarded: a slow download, a long transcription, and an SSE stream keep
  // the connection until the browser leaves, and the peer applies its own deadlines.
  upstream.on("socket", (socket) => {
    // A raw Node listener with no Effect context, so a plain timer guards the peer's handshake.
    // oxlint-disable-next-line effecttsgo/global-timers -- Runs before Effect's handlers exist.
    const connectTimeout = setTimeout(() => {
      upstream.destroy(new Error("The linked environment timed out."));
    }, UPSTREAM_TIMEOUT_MS);
    connectTimeout.unref();
    releaseConnectionPhase = () => {
      clearTimeout(connectTimeout);
      upstream.setTimeout(0);
    };
    if (socket.connecting) {
      socket.once("connect", releaseConnectionPhase);
      socket.once("secureConnect", releaseConnectionPhase);
      return;
    }
    releaseConnectionPhase();
  });
  upstream.on("error", () => {
    releaseConnectionPhase();
    // The peer's headers are already out, so a JSON body would be appended to its response.
    if (response.headersSent) {
      response.destroy();
      return;
    }
    respondJson(response, 502, { error: "That environment did not answer." });
  });
  request.on("error", () => upstream.destroy());
  response.on("close", () => {
    if (!response.writableEnded) upstream.destroy();
  });
  request.pipe(upstream);
};

type HubSession =
  | { readonly authenticated: true; readonly scopes: ReadonlySet<AuthEnvironmentScope> | null }
  | { readonly authenticated: false };

const readHubSession = async (
  request: NodeHttp.IncomingMessage,
  runtime: PeerReverseProxyRuntime,
): Promise<HubSession> => {
  try {
    if (runtime.authenticateHubSession !== undefined) {
      const scopes = await runtime.authenticateHubSession(request);
      return scopes === null ? { authenticated: false } : { authenticated: true, scopes };
    }
    return (await runtime.authenticateCookie(request))
      ? { authenticated: true, scopes: null }
      : { authenticated: false };
  } catch {
    return { authenticated: false };
  }
};

const hubSessionHasScope = (
  session: Extract<HubSession, { readonly authenticated: true }>,
  scope: AuthEnvironmentScope,
): boolean =>
  session.scopes === null ||
  sessionGrantsScope({ authenticated: true, scopes: [...session.scopes] }, scope);

/** Which Hub permission a `/proxy/hub/*` subpath needs, beyond a valid browser session. */
const hubExtensionRequirement = (
  subpath: string,
  method: string,
): "session" | "settings" | "providers" => {
  const queryIndex = subpath.indexOf("?");
  const pathname = queryIndex === -1 ? subpath : subpath.slice(0, queryIndex);
  if (pathname === "/profile") return method === "GET" ? "session" : "settings";
  if (pathname === "/ssh/hosts" && method === "GET") return "session";
  return "providers";
};

/**
 * A sandboxed iframe has no same-origin context, so the browser drops the Hub's `SameSite=Lax`
 * cookie from its asset requests. The peer signs those paths itself and answers 404 for a bad
 * signature, so the Hub only has to let them through without its own session.
 */
const isSignedAssetRequest = (
  request: NodeHttp.IncomingMessage,
  target: PeerProxyTarget,
): boolean => {
  if (target.kind !== "proxy") return false;
  const method = (request.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  const pathname = target.upstreamPath.split("?")[0] ?? "";
  return SIGNED_ASSET_PATH.test(pathname);
};

const serveHttp = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  bridge: PeerReverseProxyBridge,
  target: PeerProxyTarget,
): Promise<void> => {
  // This request never reaches the response-write guard, so its response errors land here.
  response.on("error", () => {});
  const runtime = bridge.getRuntime();
  if (runtime === null) {
    respondJson(
      response,
      503,
      { error: "The peer proxy is not ready." },
      {
        "retry-after": "1",
        connection: "close",
      },
    );
    return;
  }
  // A remote client holds the broker's MCP token rather than a Hub browser cookie.
  if (target.kind === "hub" && isHubSshMcpSubpath(target.subpath)) {
    await serveHubSshMcpRequest(request, response, runtime.baseDir);
    return;
  }
  const session: HubSession = isSignedAssetRequest(request, target)
    ? { authenticated: true, scopes: null }
    : await readHubSession(request, runtime);
  if (!session.authenticated) {
    respondJson(response, 401, { error: "A hub browser session is required." });
    return;
  }
  if (target.kind === "probe") {
    respondJson(response, 200, { enabled: true });
    return;
  }
  if (target.kind === "loop") {
    respondJson(response, 400, { error: "A peer proxy request cannot target a peer proxy." });
    return;
  }
  if (target.kind === "hub") {
    const requirement = hubExtensionRequirement(
      target.subpath,
      (request.method ?? "GET").toUpperCase(),
    );
    if (requirement !== "session" && !hubSessionHasScope(session, AuthSettingsWriteScope)) {
      respondJson(response, 403, { error: "This hub session cannot change shared settings." });
      return;
    }
    if (requirement === "providers" && !hubSessionHasScope(session, AuthProvidersManageScope)) {
      respondJson(response, 403, { error: "This hub session cannot manage providers." });
      return;
    }
    await serveHubExtensionRequest(request, response, runtime.baseDir, target.subpath);
    return;
  }
  const origin = await runtime.resolvePeerOrigin(target.environmentId);
  if (origin === null) {
    respondJson(response, 502, { error: "That environment is not reachable from here." });
    return;
  }
  forwardHttp(request, response, origin, target.environmentId, target.upstreamPath);
};

const serveUpgrade = async (
  request: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: Buffer,
  bridge: PeerReverseProxyBridge,
  target: PeerProxyTarget,
): Promise<void> => {
  // This request never reaches the response-write guard, so its socket errors land here.
  socket.on("error", () => socket.destroy());
  const runtime = bridge.getRuntime();
  if (runtime === null) {
    rejectUpgrade(socket, 503, "Service Unavailable");
    return;
  }
  const session = await readHubSession(request, runtime);
  if (!session.authenticated) {
    rejectUpgrade(socket, 401, "Unauthorized");
    return;
  }
  if (target.kind !== "proxy") {
    rejectUpgrade(socket, 400, "Bad Request");
    return;
  }
  const origin = await runtime.resolvePeerOrigin(target.environmentId);
  if (origin === null) {
    rejectUpgrade(socket, 502, "Bad Gateway");
    return;
  }
  const headers: NodeHttp.OutgoingHttpHeaders = { ...request.headers };
  for (const name of HUB_ONLY_REQUEST_HEADERS) delete headers[name];
  headers["connection"] = "Upgrade";
  headers["upgrade"] = "websocket";
  const url = new URL(target.upstreamPath, origin);
  if (url.origin !== new URL(origin).origin || url.pathname.startsWith(PEER_PROXY_PATH_PREFIX)) {
    rejectUpgrade(socket, 400, "Bad Request");
    return;
  }
  const transport = url.protocol === "https:" ? NodeHttps : NodeHttp;
  // The handshake hands this connection to the caller, so it gets a socket of its own.
  const upstream = transport.request(url, { method: request.method, headers, agent: false });
  let handedOver = false;
  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    if (handedOver) return;
    upstream.destroy(new Error("The linked environment timed out."));
  });
  upstream.on("upgrade", (message, upstreamSocket, upstreamHead) => {
    handedOver = true;
    upstream.setTimeout(0);
    if (socket.destroyed) {
      upstreamSocket.destroy();
      return;
    }
    socket.write(
      handshake(
        message.statusCode ?? 101,
        message.statusMessage ?? "Switching Protocols",
        message.rawHeaders,
      ),
    );
    if (head.length > 0) upstreamSocket.write(head);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    socket.pipe(upstreamSocket);
    upstreamSocket.pipe(socket);
    const closeBoth = () => {
      upstreamSocket.destroy();
      socket.destroy();
    };
    upstreamSocket.on("error", closeBoth);
    socket.on("error", closeBoth);
    upstreamSocket.on("close", () => socket.destroy());
    socket.on("close", () => upstreamSocket.destroy());
  });
  upstream.on("response", (message) => {
    handedOver = true;
    upstream.setTimeout(0);
    if (socket.destroyed) {
      message.destroy();
      return;
    }
    socket.write(
      handshake(
        message.statusCode ?? 502,
        message.statusMessage ?? "Bad Gateway",
        message.rawHeaders,
        true,
      ),
    );
    message.on("error", () => socket.destroy());
    message.pipe(socket);
  });
  upstream.on("error", () => {
    if (!handedOver) rejectUpgrade(socket, 502, "Bad Gateway");
  });
  socket.on("close", () => {
    if (!handedOver) upstream.destroy();
  });
  upstream.end();
};

const proxyHttpRequest = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  bridge: PeerReverseProxyBridge,
  desktopSsh: boolean,
  peerProxy: boolean,
): boolean => {
  const url = request.url ?? "";
  const ssh = desktopSsh && url.startsWith(DESKTOP_SSH_PREFIX);
  if (!peerProxy && !ssh) return false;
  const target =
    ssh && url === `${DESKTOP_SSH_PREFIX}_enabled`
      ? { kind: "probe" as const }
      : parsePeerProxyRequestUrl(url);
  if (target === null) return false;
  if (ssh && !(target.kind === "hub" && isHubSshMcpSubpath(target.subpath))) {
    const origin = request.headers.origin;
    if (origin === undefined || DESKTOP_RENDERER_ORIGINS.some((allowed) => origin === allowed)) {
      response.setHeader("access-control-allow-origin", origin ?? DESKTOP_RENDERER_ORIGINS[0]);
      response.setHeader("vary", "Origin");
      if (request.method === "OPTIONS") {
        response.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE");
        response.setHeader("access-control-allow-headers", "authorization, content-type");
        response.writeHead(204).end();
        return true;
      }
    }
    if (!peerProxy && !request.headers.authorization?.startsWith("Bearer ")) {
      respondJson(response, 401, { error: "Desktop session required." });
      return true;
    }
  }
  serveHttp(request, response, bridge, target).catch(() => {
    respondJson(response, 502, { error: "The peer proxy could not reach that environment." });
  });
  return true;
};

const proxyUpgradeRequest = (
  request: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: Buffer,
  bridge: PeerReverseProxyBridge,
): boolean => {
  const target = parsePeerProxyRequestUrl(request.url ?? "");
  if (target === null) return false;
  serveUpgrade(request, socket, head, bridge, target).catch(() => {
    rejectUpgrade(socket, 502, "Bad Gateway");
  });
  return true;
};

/**
 * Takes `/proxy/env/*` at the outermost Node listener. Node emits `request` and `upgrade` to every
 * listener, so a path the proxy answers has to stop the event instead of letting Effect answer a
 * second time. Every other event is emitted untouched.
 */
export function attachPeerReverseProxy<T extends NodeHttp.Server>(
  server: T,
  bridge: PeerReverseProxyBridge,
  env: Readonly<Record<string, string | undefined>> = process.env,
): T {
  const peerProxy = isPeerReverseProxyEnabled(env);
  const desktopSsh = env.T3CODE_DESKTOP_SSH === "1";
  if (!peerProxy && !desktopSsh) return server;
  // Node hands over an upgrade only when something listens for it; the proxy answers before this.
  if (peerProxy) server.on("upgrade", () => {});
  const responsesInFlight = new WeakMap<object, number>();
  const emit = server.emit.bind(server);
  server.emit = (event: string, ...args: unknown[]) => {
    if (event === "request") {
      const [request, response] = args as [NodeHttp.IncomingMessage, NodeHttp.ServerResponse];
      if (proxyHttpRequest(request, response, bridge, desktopSsh, peerProxy)) {
        // A proxied response never reaches keepIdleConnections, so release its socket here when
        // shutdown has begun and this was the last response pipelined on it.
        const socket = request.socket;
        responsesInFlight.set(socket, (responsesInFlight.get(socket) ?? 0) + 1);
        response.once("close", () => {
          const left = (responsesInFlight.get(socket) ?? 1) - 1;
          responsesInFlight.set(socket, left);
          if (left === 0 && !server.listening) socket.end();
        });
        return true;
      }
    } else if (peerProxy && event === "upgrade") {
      const [request, socket, head] = args as [NodeHttp.IncomingMessage, NodeStream.Duplex, Buffer];
      if (proxyUpgradeRequest(request, socket, head, bridge)) return true;
    }
    return emit(event, ...args);
  };
  return server;
}

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

export const registerPeerReverseProxyRuntime = (bridge: PeerReverseProxyBridge) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const config = yield* ServerConfig.ServerConfig;
      const links = yield* PeerLinks.PeerLinks;
      const clock = yield* Clock.Clock;
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const resolvedOrigins = new Map<string, { origin: string; expiresAt: number }>();

      const resolvePeerOrigin = async (environmentId: EnvironmentId): Promise<string | null> => {
        const cached = resolvedOrigins.get(environmentId);
        if (cached !== undefined && cached.expiresAt > clock.currentTimeMillisUnsafe()) {
          return cached.origin;
        }
        resolvedOrigins.delete(environmentId);
        const resolved = await runPromise(
          links.resolve(environmentId).pipe(
            Effect.timeoutOption(PEER_RESOLVE_TIMEOUT),
            Effect.orElseSucceed(() => Option.none()),
          ),
        );
        if (Option.isNone(resolved)) return null;
        const origin = originOf(resolved.value.url);
        if (origin === null) return null;
        resolvedOrigins.set(environmentId, {
          origin,
          expiresAt: clock.currentTimeMillisUnsafe() + PEER_ORIGIN_TTL_MS,
        });
        return origin;
      };

      const authenticateHubSession = (
        request: NodeHttp.IncomingMessage,
      ): Promise<ReadonlySet<AuthEnvironmentScope> | null> => {
        const headers: Record<string, string> = {};
        if (
          config.mode === "desktop" &&
          request.url?.startsWith(DESKTOP_SSH_PREFIX) &&
          request.headers.authorization
        ) {
          headers.authorization = request.headers.authorization;
        }
        for (const name of HUB_SESSION_HEADERS) {
          if (name === "cookie" && headers.authorization) continue;
          const value = request.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        return runPromise(
          auth
            .authenticateHttpRequest(
              HttpServerRequest.fromWeb(new Request("http://hub/proxy/env")).modify({
                headers: Headers.fromInput(headers),
              }),
            )
            .pipe(
              Effect.map((session) => new Set(session.scopes)),
              Effect.orElseSucceed(() => null),
            ),
        );
      };

      bridge.setRuntime({
        baseDir: config.baseDir,
        authenticateCookie: async (request) => (await authenticateHubSession(request)) !== null,
        authenticateHubSession,
        resolvePeerOrigin,
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          bridge.clearRuntime();
          // The built-in broker owns child process groups and a temporary key directory.
          disposeBuiltinSshBroker(config.baseDir);
        }),
      );
    }),
  );
