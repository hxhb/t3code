// Settings every browser signed in to this Hub shares, kept in the Hub's own base directory, and
// the `/admin/*` requests those browsers send to a local t3-ssh-broker on their behalf.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Answers before Effect's handlers exist.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isLocalLoopbackHost, isPrivateNetworkHost } from "@t3tools/shared/hostClassification";

import { SshExecutor } from "./sshBroker/executor.ts";
import { writeFileAtomic } from "./sshBroker/crypto.ts";
import { handleBrokerAdminRequest, handleBrokerMcpRequest } from "./sshBroker/server.ts";
import { SshBrokerStore } from "./sshBroker/store.ts";
import { BROKER_VERSION } from "./sshBroker/types.ts";

/** Where every Hub extension lives; `PeerReverseProxy` claims these paths before T3 Code does. */
export const HUB_EXTENSION_PATH_PREFIX = "/proxy/hub/";

export const HUB_PROFILE_FILE_NAME = "hub-client-profile.json";
export const HUB_SSH_BROKER_FILE_NAME = "hub-ssh-broker.json";

/** Where a t3-ssh-broker started with its own defaults listens on this machine. */
export const DEFAULT_SSH_BROKER_URL = "http://127.0.0.1:3790";
export const DEFAULT_SSH_MCP_ENDPOINT = "http://127.0.0.1:3790/mcp";

/** The broker either runs inside this Hub's process or as the standalone t3-ssh-broker. */
export type SshBrokerMode = "builtin" | "external";

/** The MCP server name a client registers for the SSH tools this Hub exposes. */
export const HUB_SSH_MCP_SERVER_NAME = "t3-ssh";

/**
 * The one Hub path a caller reaches without a Hub browser cookie: it speaks the broker's MCP
 * endpoint through this Hub's own origin for clients that only hold the broker's MCP token.
 */
export const HUB_SSH_MCP_SUBPATH = "/ssh/mcp";

/** What the Hub shares with a browser that signs in; `exists: false` until one saves it. */
export interface HubProfileDocument {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly updatedAt: string;
  readonly clientSettings: Record<string, unknown> | null;
  readonly theme: Record<string, string | null>;
  readonly sharedServerSettings: Record<string, unknown> | null;
}

interface StoredSshBrokerConfig {
  readonly mode: SshBrokerMode;
  readonly enabled: boolean;
  readonly brokerUrl: string;
  readonly adminToken: string;
  readonly mcpEndpoint: string;
  readonly autoProvisionMcp: boolean;
}

interface SshBrokerConfigView {
  readonly mode: SshBrokerMode;
  readonly enabled: boolean;
  readonly brokerUrl: string;
  readonly hasAdminToken: boolean;
  readonly hasMcpToken: boolean;
  readonly mcpEndpoint: string;
  readonly autoProvisionMcp: boolean;
}

const MAX_PROFILE_BODY_BYTES = 1024 * 1024;
const MAX_SSH_CONFIG_BODY_BYTES = 64 * 1024;
const BROKER_TIMEOUT_MS = 30_000;
const BROKER_TEST_TIMEOUT_MS = 40_000;
const BROKER_HEALTH_BODY_LIMIT_BYTES = 64 * 1024;

/** Longer than the broker's 300s ceiling on `ssh_exec`, so this Hub never cuts a command short. */
const BROKER_MCP_TIMEOUT_MS = 310_000;

const NOT_CONFIGURED = { error: "SSH broker is not configured or disabled." } as const;

/** A broker MCP token arrives once, in the header this Hub hands to the broker unchanged. */
const BEARER_AUTHORIZATION_PATTERN = /^Bearer\s+\S+/iu;

/** The browser's session and this connection's framing belong to the Hub, not to the broker. */
const HUB_ONLY_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "proxy-connection",
  "upgrade",
  "authorization",
]);

const HOP_BY_HOP_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
]);

const JSON_RESPONSE_HEADERS: NodeHttp.OutgoingHttpHeaders = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const respondJson = (response: NodeHttp.ServerResponse, statusCode: number, body: unknown) => {
  if (response.headersSent || response.writableEnded) return;
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    ...JSON_RESPONSE_HEADERS,
    "content-length": String(Buffer.byteLength(payload)),
  });
  response.end(payload);
};

const respondMethodNotAllowed = (response: NodeHttp.ServerResponse, allowed: string) => {
  if (response.headersSent || response.writableEnded) return;
  const payload = JSON.stringify({ error: "Method not allowed." });
  response.writeHead(405, {
    ...JSON_RESPONSE_HEADERS,
    allow: allowed,
    "content-length": String(Buffer.byteLength(payload)),
  });
  response.end(payload);
};

interface ReadBody {
  readonly tooLarge: boolean;
  readonly value: unknown;
}

const readJsonBody = (request: NodeHttp.IncomingMessage, limitBytes: number): Promise<ReadBody> =>
  new Promise((resolve) => {
    const chunks: Array<Buffer> = [];
    let received = 0;
    let settled = false;
    const settle = (body: ReadBody) => {
      if (settled) return;
      settled = true;
      resolve(body);
    };
    request.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received > limitBytes) {
        settle({ tooLarge: true, value: undefined });
        return;
      }
      chunks.push(chunk);
    });
    request.on("error", () => settle({ tooLarge: false, value: undefined }));
    // A client that disconnects mid-body never emits "end"; settle so the caller stops waiting.
    request.on("close", () => settle({ tooLarge: false, value: undefined }));
    request.on("end", () => {
      try {
        settle({ tooLarge: false, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        settle({ tooLarge: false, value: undefined });
      }
    });
  });

const readJsonFile = (file: string): unknown => {
  try {
    return JSON.parse(NodeFS.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

const profilePath = (baseDir: string) => NodePath.join(baseDir, HUB_PROFILE_FILE_NAME);
const sshBrokerPath = (baseDir: string) => NodePath.join(baseDir, HUB_SSH_BROKER_FILE_NAME);

const readProfile = (file: string): HubProfileDocument | null => {
  const stored = readJsonFile(file);
  if (!isRecord(stored)) return null;
  const theme: Record<string, string | null> = {};
  if (isRecord(stored["theme"])) {
    for (const [key, value] of Object.entries(stored["theme"])) {
      if (value === null || typeof value === "string") theme[key] = value;
    }
  }
  const clientSettings = stored["clientSettings"];
  const sharedServerSettings = stored["sharedServerSettings"];
  return {
    schemaVersion: 1,
    revision: typeof stored["revision"] === "number" ? stored["revision"] : 0,
    updatedAt: typeof stored["updatedAt"] === "string" ? stored["updatedAt"] : "",
    clientSettings: isRecord(clientSettings) ? clientSettings : null,
    theme,
    sharedServerSettings: isRecord(sharedServerSettings) ? sharedServerSettings : null,
  };
};

interface ProfileInput {
  readonly expectedRevision: number | undefined;
  readonly clientSettings: Record<string, unknown> | null;
  readonly theme: Record<string, string | null>;
  readonly sharedServerSettings: Record<string, unknown> | null;
}

const readNullableRecord = (
  value: unknown,
):
  | { readonly ok: true; readonly value: Record<string, unknown> | null }
  | { readonly ok: false } => {
  if (value === undefined || value === null) return { ok: true, value: null };
  return isRecord(value) ? { ok: true, value } : { ok: false };
};

const readProfileInput = (body: unknown): ProfileInput | null => {
  if (!isRecord(body)) return null;
  const expectedRevision = body["expectedRevision"];
  if (
    expectedRevision !== undefined &&
    (typeof expectedRevision !== "number" ||
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 0)
  ) {
    return null;
  }
  const clientSettings = readNullableRecord(body["clientSettings"]);
  const sharedServerSettings = readNullableRecord(body["sharedServerSettings"]);
  if (!clientSettings.ok || !sharedServerSettings.ok) return null;
  const theme: Record<string, string | null> = {};
  const rawTheme = body["theme"];
  if (rawTheme !== undefined && rawTheme !== null) {
    if (!isRecord(rawTheme)) return null;
    for (const [key, value] of Object.entries(rawTheme)) {
      if (value !== null && typeof value !== "string") return null;
      theme[key] = value;
    }
  }
  return {
    expectedRevision: expectedRevision as number | undefined,
    clientSettings: clientSettings.value,
    theme,
    sharedServerSettings: sharedServerSettings.value,
  };
};

const serveProfile = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  baseDir: string,
  method: string,
): Promise<void> => {
  const file = profilePath(baseDir);
  if (method === "GET") {
    const profile = readProfile(file);
    respondJson(
      response,
      200,
      profile === null ? { exists: false, profile: null } : { exists: true, profile },
    );
    return;
  }
  if (method !== "PUT") {
    respondMethodNotAllowed(response, "GET, PUT");
    return;
  }
  const body = await readJsonBody(request, MAX_PROFILE_BODY_BYTES);
  if (body.tooLarge) {
    request.resume();
    respondJson(response, 413, { error: "The profile is too large." });
    return;
  }
  const input = readProfileInput(body.value);
  if (input === null) {
    respondJson(response, 400, { error: "The profile body is not a valid profile." });
    return;
  }
  const current = readProfile(file);
  const revision = current?.revision ?? 0;
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
    respondJson(response, 409, {
      error: "Profile has been updated by another client.",
      profile: current,
    });
    return;
  }
  const profile: HubProfileDocument = {
    schemaVersion: 1,
    revision: revision + 1,
    updatedAt: new Date().toISOString(),
    clientSettings: input.clientSettings,
    theme: input.theme,
    sharedServerSettings: input.sharedServerSettings,
  };
  writeFileAtomic(file, `${JSON.stringify(profile, null, 2)}\n`);
  respondJson(response, 200, { exists: true, profile });
};

/** A Hub without a broker file has always been told an empty one is stored; treat it as built-in. */
const DEFAULT_SSH_BROKER_CONFIG: StoredSshBrokerConfig = {
  mode: "builtin",
  enabled: true,
  brokerUrl: "",
  adminToken: "",
  mcpEndpoint: "",
  autoProvisionMcp: true,
};

const isSshBrokerMode = (value: unknown): value is SshBrokerMode =>
  value === "builtin" || value === "external";

/**
 * Reads the stored broker config. Files written before `mode` existed are inferred: a working
 * external broker stays external, and an empty or disabled file becomes an enabled built-in one.
 */
const readSshBrokerConfig = (file: string): StoredSshBrokerConfig | null => {
  const stored = readJsonFile(file);
  if (!isRecord(stored)) return null;
  const enabled = stored["enabled"] === true;
  const brokerUrl = typeof stored["brokerUrl"] === "string" ? stored["brokerUrl"] : "";
  const adminToken = typeof stored["adminToken"] === "string" ? stored["adminToken"] : "";
  const mcpEndpoint = typeof stored["mcpEndpoint"] === "string" ? stored["mcpEndpoint"] : "";
  const autoProvisionMcp = stored["autoProvisionMcp"] !== false;
  const rawMode = stored["mode"];
  const mode: SshBrokerMode = isSshBrokerMode(rawMode)
    ? rawMode
    : enabled && brokerUrl !== "" && adminToken !== ""
      ? "external"
      : "builtin";
  const legacyUnconfiguredBuiltin =
    !isSshBrokerMode(rawMode) &&
    mode === "builtin" &&
    !enabled &&
    brokerUrl === "" &&
    adminToken === "";
  return {
    mode,
    enabled: legacyUnconfiguredBuiltin ? true : enabled,
    brokerUrl,
    adminToken,
    mcpEndpoint,
    autoProvisionMcp,
  };
};

const effectiveSshBrokerConfig = (baseDir: string): StoredSshBrokerConfig =>
  readSshBrokerConfig(sshBrokerPath(baseDir)) ?? DEFAULT_SSH_BROKER_CONFIG;

const sshBrokerConfigView = (
  config: StoredSshBrokerConfig,
  baseDir: string,
): SshBrokerConfigView => ({
  mode: config.mode,
  enabled: config.enabled,
  brokerUrl: config.brokerUrl,
  hasAdminToken: config.adminToken !== "",
  hasMcpToken: hasSshBrokerMcpToken(config, baseDir),
  mcpEndpoint: config.mcpEndpoint,
  autoProvisionMcp: config.autoProvisionMcp,
});

/** A built-in broker has a token as soon as it may run; an external one must have one on disk. */
const hasSshBrokerMcpToken = (config: StoredSshBrokerConfig, baseDir: string): boolean => {
  if (config.mode === "builtin") {
    return (
      config.enabled ||
      NodeFS.existsSync(NodePath.join(builtinSshBrokerDir(baseDir), "tokens.json"))
    );
  }
  if (!isExternalBrokerActive(config)) return false;
  // Only a loopback broker writes a token file this Hub can read, matching what provision serves.
  const brokerUrl = parseBrokerUrl(config.brokerUrl);
  return (
    brokerUrl !== null &&
    isLocalLoopbackHost(brokerUrl.hostname) &&
    findLocalSshBrokerMcpToken(baseDir, config.adminToken) !== null
  );
};

/** IMDS and other link-local targets are never a broker, even on a private network range. */
const isLinkLocalBrokerHost = (host: string): boolean => {
  let normalized = host.toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (/(?:^|:)169\.254\.\d{1,3}\.\d{1,3}$/u.test(normalized)) return true;
  const firstHextet = normalized.split(":", 1)[0] ?? "";
  if (!/^[0-9a-f]{1,4}$/u.test(firstHextet)) return false;
  const value = Number.parseInt(firstHextet, 16);
  return (value & 0xffc0) === 0xfe80;
};

/** A broker URL the Hub is willing to call: plain http(s) on this machine or a private network. */
const parseBrokerUrl = (value: string): URL | null => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  const host = url.hostname;
  if (host === "" || isLinkLocalBrokerHost(host)) return null;
  return isLocalLoopbackHost(host) || isPrivateNetworkHost(host) ? url : null;
};

interface SshBrokerConfigInput {
  readonly ok: true;
  readonly config: StoredSshBrokerConfig;
}
interface SshBrokerConfigRejection {
  readonly ok: false;
  readonly error: string;
}

const readSshBrokerConfigInput = (
  body: unknown,
  current: StoredSshBrokerConfig,
): SshBrokerConfigInput | SshBrokerConfigRejection => {
  if (!isRecord(body)) return { ok: false, error: "The config body is not an object." };
  const mode = body["mode"] === undefined ? current.mode : body["mode"];
  if (!isSshBrokerMode(mode)) {
    return { ok: false, error: 'mode must be "builtin" or "external".' };
  }
  const enabled = body["enabled"] === undefined ? current.enabled : body["enabled"];
  if (typeof enabled !== "boolean") {
    return { ok: false, error: "enabled must be a boolean." };
  }
  const brokerUrl = body["brokerUrl"] === undefined ? current.brokerUrl : body["brokerUrl"];
  if (typeof brokerUrl !== "string") {
    return { ok: false, error: "brokerUrl must be a string." };
  }
  const explicitBrokerUrl = brokerUrl.trim().replace(/\/+$/u, "");
  const trimmedBrokerUrl =
    mode === "external" && explicitBrokerUrl === "" && enabled
      ? DEFAULT_SSH_BROKER_URL
      : explicitBrokerUrl;
  // A built-in broker listens nowhere, so it needs no URL; an external one must stay reachable.
  if (mode === "external" && (enabled || trimmedBrokerUrl !== "")) {
    if (parseBrokerUrl(trimmedBrokerUrl) === null) {
      return {
        ok: false,
        error: "brokerUrl must be an http or https URL on a loopback or private network address.",
      };
    }
  }
  const mcpEndpoint = body["mcpEndpoint"] === undefined ? current.mcpEndpoint : body["mcpEndpoint"];
  if (typeof mcpEndpoint !== "string") {
    return { ok: false, error: "mcpEndpoint must be a string." };
  }
  const trimmedMcpEndpoint =
    mode === "external" && mcpEndpoint.trim() === "" && enabled && trimmedBrokerUrl !== ""
      ? `${trimmedBrokerUrl}/mcp`
      : mcpEndpoint.trim();
  // An absent token keeps the saved one; an empty string clears it. Neither reads it back.
  const adminToken = Object.hasOwn(body, "adminToken") ? body["adminToken"] : current.adminToken;
  if (typeof adminToken !== "string") {
    return { ok: false, error: "adminToken must be a string." };
  }
  const autoProvisionMcp =
    body["autoProvisionMcp"] === undefined ? current.autoProvisionMcp : body["autoProvisionMcp"];
  if (typeof autoProvisionMcp !== "boolean") {
    return { ok: false, error: "autoProvisionMcp must be a boolean." };
  }
  return {
    ok: true,
    config: {
      mode,
      enabled,
      brokerUrl: trimmedBrokerUrl,
      adminToken,
      mcpEndpoint: trimmedMcpEndpoint,
      autoProvisionMcp,
    },
  };
};

const serveSshConfig = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  baseDir: string,
  method: string,
): Promise<void> => {
  const file = sshBrokerPath(baseDir);
  if (method === "GET") {
    respondJson(response, 200, sshBrokerConfigView(effectiveSshBrokerConfig(baseDir), baseDir));
    return;
  }
  if (method !== "PUT") {
    respondMethodNotAllowed(response, "GET, PUT");
    return;
  }
  const body = await readJsonBody(request, MAX_SSH_CONFIG_BODY_BYTES);
  if (body.tooLarge) {
    request.resume();
    respondJson(response, 413, { error: "The config is too large." });
    return;
  }
  const current = readSshBrokerConfig(file) ?? DEFAULT_SSH_BROKER_CONFIG;
  const input = readSshBrokerConfigInput(body.value, current);
  if (!input.ok) {
    respondJson(response, 400, { error: input.error });
    return;
  }
  writeFileAtomic(file, `${JSON.stringify(input.config, null, 2)}\n`, 0o600);
  respondJson(response, 200, sshBrokerConfigView(input.config, baseDir));
};

/** t3-ssh-broker writes 64 lowercase hex characters for each of its tokens. */
const SSH_BROKER_TOKEN_PATTERN = /^[0-9a-f]{64}$/u;
const SSH_BROKER_DETECT_TIMEOUT_MS = 5_000;

interface BrokerHealthProbe {
  readonly statusCode: number;
  readonly body: Record<string, unknown> | null;
}

/** A health answer from the broker, or null when nothing answered before the timeout. */
const probeBrokerHealth = (
  brokerUrl: string,
  adminToken: string | null,
  timeoutMs: number,
): Promise<BrokerHealthProbe | null> =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (value: BrokerHealthProbe | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let url: URL;
    try {
      url = brokerAdminUrl(brokerUrl, "/admin/health", "");
    } catch {
      finish(null);
      return;
    }
    const headers: NodeHttp.OutgoingHttpHeaders = { accept: "application/json" };
    if (adminToken !== null) headers["authorization"] = `Bearer ${adminToken}`;
    const transport = url.protocol === "https:" ? NodeHttps : NodeHttp;
    const upstream = transport.request(url, { method: "GET", headers }, (message) => {
      const chunks: Array<Buffer> = [];
      let totalBytes = 0;
      let tooLarge = false;
      message.on("data", (chunk: Buffer) => {
        if (tooLarge) return;
        totalBytes += chunk.byteLength;
        if (totalBytes > BROKER_HEALTH_BODY_LIMIT_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      message.on("error", () => finish(null));
      message.on("end", () => {
        if (tooLarge) {
          finish(null);
          return;
        }
        const statusCode = message.statusCode ?? 0;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          finish({ statusCode, body: isRecord(parsed) ? parsed : null });
        } catch {
          finish({ statusCode, body: null });
        }
      });
    });
    upstream.setTimeout(timeoutMs, () => {
      upstream.destroy();
      finish(null);
    });
    upstream.on("error", () => finish(null));
    upstream.on("close", () => finish(null));
    upstream.end();
  });

const readBrokerAdminToken = (file: string): string | null => {
  const stored = readJsonFile(file);
  if (!isRecord(stored)) return null;
  const adminToken = stored["adminToken"];
  return typeof adminToken === "string" && SSH_BROKER_TOKEN_PATTERN.test(adminToken)
    ? adminToken
    : null;
};

/** Local t3-ssh-broker token files, most specific first and deduplicated. */
const brokerTokenFileCandidates = (baseDir: string): Array<string> => {
  const files: Array<string> = [];
  const push = (file: string) => {
    if (!files.includes(file)) files.push(file);
  };
  const stateDir = process.env["T3_SSH_BROKER_STATE_DIR"];
  if (stateDir !== undefined && stateDir !== "") push(NodePath.join(stateDir, "tokens.json"));
  push(NodePath.join(baseDir, "ssh-broker", "tokens.json"));
  if (process.env["T3_SSH_BROKER_DISABLE_DEFAULT_TOKEN_SCAN"] !== "1") {
    push(NodePath.join(NodeOS.homedir(), ".t3-ssh-broker", "tokens.json"));
    push("/var/lib/t3-ssh-broker/tokens.json");
  }
  return files;
};

/** The built-in broker's state, one instance per Hub base directory, created on first use. */
const builtinSshBrokers = new Map<
  string,
  { readonly store: SshBrokerStore; readonly executor: SshExecutor }
>();

const builtinSshBrokerDir = (baseDir: string): string =>
  NodePath.join(NodePath.resolve(baseDir), "ssh-broker");

const getBuiltinSshBroker = (
  baseDir: string,
): { readonly store: SshBrokerStore; readonly executor: SshExecutor } => {
  const key = NodePath.resolve(baseDir);
  const cached = builtinSshBrokers.get(key);
  // A removed state directory means the cached instance reads files that no longer exist.
  if (cached !== undefined && NodeFS.existsSync(cached.store.tokensFile)) return cached;
  const stateDir = builtinSshBrokerDir(key);
  const store = new SshBrokerStore({ stateDir });
  const broker = {
    store,
    executor: new SshExecutor({
      stateDir: store.stateDir,
      redactSecrets: () => store.getAllSecrets(),
    }),
  };
  builtinSshBrokers.set(key, broker);
  return broker;
};

export const __clearBuiltinSshBrokersForTests = (): void => {
  builtinSshBrokers.clear();
};

/**
 * Stops the built-in broker's in-flight process groups and forgets its cached instance, so a Hub
 * that is shutting down leaves nothing running behind it.
 */
export const disposeBuiltinSshBroker = (baseDir: string): void => {
  const key = NodePath.resolve(baseDir);
  const broker = builtinSshBrokers.get(key);
  if (broker === undefined) return;
  builtinSshBrokers.delete(key);
  broker.executor.dispose();
};

/**
 * How many hosts the built-in broker holds, without starting it for a Hub that never had any:
 * creating the store writes the master key and token files, which a no-hosts Hub must not do.
 */
const builtinSshBrokerHostCount = (baseDir: string): number => {
  const key = NodePath.resolve(baseDir);
  const cached = builtinSshBrokers.get(key);
  if (cached !== undefined && NodeFS.existsSync(cached.store.tokensFile)) {
    return cached.store.listAdminHosts().length;
  }
  if (!NodeFS.existsSync(builtinSshBrokerDir(key))) return 0;
  return getBuiltinSshBroker(key).store.listAdminHosts().length;
};

/** The MCP token a local broker wrote for exactly this admin token, if this Hub can read it. */
const findLocalSshBrokerMcpToken = (baseDir: string, adminToken: string): string | null => {
  if (adminToken === "") return null;
  for (const file of brokerTokenFileCandidates(baseDir)) {
    const stored = readJsonFile(file);
    if (!isRecord(stored)) continue;
    if (stored["adminToken"] !== adminToken) continue;
    const mcpToken = stored["mcpToken"];
    if (typeof mcpToken !== "string" || !SSH_BROKER_TOKEN_PATTERN.test(mcpToken)) continue;
    return mcpToken;
  }
  return null;
};

const SSH_BROKER_TOKEN_FINGERPRINT_LENGTH = 12;

/** A short, non-reversible identifier a client can log without holding the token itself. */
const sshBrokerTokenFingerprint = (token: string): string =>
  NodeCrypto.createHash("sha256")
    .update(token)
    .digest("hex")
    .slice(0, SSH_BROKER_TOKEN_FINGERPRINT_LENGTH);

/**
 * Finds a local t3-ssh-broker by trying the tokens on this machine, then saves the working one.
 * Only loopback brokers qualify: the token files are local, so a remote broker is out of scope.
 */
const serveSshDetect = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  baseDir: string,
  method: string,
): Promise<void> => {
  if (method !== "POST") {
    respondMethodNotAllowed(response, "POST");
    return;
  }
  const body = await readJsonBody(request, MAX_SSH_CONFIG_BODY_BYTES);
  if (body.tooLarge) {
    request.resume();
    respondJson(response, 413, { error: "The config is too large." });
    return;
  }
  const input = isRecord(body.value) ? body.value : {};
  const current = effectiveSshBrokerConfig(baseDir);
  const bodyBrokerUrl = typeof input["brokerUrl"] === "string" ? input["brokerUrl"].trim() : "";
  const targetBrokerUrl = (bodyBrokerUrl || current.brokerUrl || DEFAULT_SSH_BROKER_URL).replace(
    /\/+$/u,
    "",
  );
  const parsed = parseBrokerUrl(targetBrokerUrl);
  if (parsed === null || !isLocalLoopbackHost(parsed.hostname)) {
    respondJson(response, 400, {
      ok: false,
      detected: false,
      error: "Auto-detect only works for a local loopback broker URL.",
    });
    return;
  }
  const bodyMcpEndpoint =
    typeof input["mcpEndpoint"] === "string" ? input["mcpEndpoint"].trim() : "";
  const targetMcpEndpoint = bodyMcpEndpoint || current.mcpEndpoint || `${targetBrokerUrl}/mcp`;

  const candidates: Array<string> = [];
  const pushToken = (token: string | null) => {
    if (token !== null && token !== "" && !candidates.includes(token)) candidates.push(token);
  };
  const savedToken = current.adminToken === "" ? null : current.adminToken;
  pushToken(savedToken);
  for (const file of brokerTokenFileCandidates(baseDir)) pushToken(readBrokerAdminToken(file));

  // Prove the target speaks t3-ssh-broker before presenting any token: otherwise an unrelated
  // local port could harvest a token just by answering 401 once.
  const preflight = await probeBrokerHealth(targetBrokerUrl, null, SSH_BROKER_DETECT_TIMEOUT_MS);
  if (preflight === null) {
    if (candidates.length > 0) {
      respondJson(response, 200, {
        ok: false,
        detected: false,
        reason: "broker-unreachable",
        error: `Found a local broker token, but t3-ssh-broker did not answer at ${targetBrokerUrl}.`,
      });
      return;
    }
    respondJson(response, 200, {
      ok: false,
      detected: false,
      reason: "not-found",
      error: `No local t3-ssh-broker is listening at ${targetBrokerUrl}.`,
    });
    return;
  }
  const brokerLike =
    preflight.statusCode === 401 &&
    preflight.body !== null &&
    Object.hasOwn(preflight.body, "error");
  if (!brokerLike) {
    respondJson(response, 200, {
      ok: false,
      detected: false,
      reason: "not-a-broker",
      error: `The service at ${targetBrokerUrl} is not a t3-ssh-broker; refusing to send any token.`,
    });
    return;
  }

  for (const adminToken of candidates) {
    const health = await probeBrokerHealth(
      targetBrokerUrl,
      adminToken,
      SSH_BROKER_DETECT_TIMEOUT_MS,
    );
    if (health === null) continue;
    const healthBody = health.body;
    if (health.statusCode !== 200 || healthBody === null || healthBody["ok"] !== true) continue;
    const nextConfig: StoredSshBrokerConfig = {
      mode: "external",
      enabled: true,
      brokerUrl: targetBrokerUrl,
      adminToken,
      mcpEndpoint: targetMcpEndpoint,
      autoProvisionMcp: current.autoProvisionMcp,
    };
    writeFileAtomic(sshBrokerPath(baseDir), `${JSON.stringify(nextConfig, null, 2)}\n`, 0o600);
    respondJson(response, 200, {
      ok: true,
      detected: true,
      config: sshBrokerConfigView(nextConfig, baseDir),
      health: {
        ok: true,
        configured: true,
        hostCount: typeof healthBody["hostCount"] === "number" ? healthBody["hostCount"] : null,
        version: typeof healthBody["version"] === "string" ? healthBody["version"] : null,
        error: null,
      },
    });
    return;
  }

  respondJson(response, 200, {
    ok: false,
    detected: false,
    reason: "token-not-readable",
    error: "t3-ssh-broker is running, but its token file is not readable by the Hub.",
  });
};

/** An external broker is usable only once both its address and token are saved. */
const isExternalBrokerActive = (config: StoredSshBrokerConfig): boolean =>
  config.mode === "external" &&
  config.enabled &&
  config.brokerUrl !== "" &&
  parseBrokerUrl(config.brokerUrl) !== null &&
  config.adminToken !== "";

/** Runs one admin call against the built-in broker in this process, with no HTTP round trip. */
const serveBuiltinSshBrokerAdmin = async (
  baseDir: string,
  adminPath: string,
  search: string,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
): Promise<void> => {
  const broker = getBuiltinSshBroker(baseDir);
  await handleBrokerAdminRequest(
    broker.store,
    broker.executor,
    BROKER_VERSION,
    request,
    response,
    new URL(`http://broker.local${adminPath}${search}`),
  );
};

const brokerAdminUrl = (brokerUrl: string, adminPath: string, search: string): URL => {
  const url = new URL(brokerUrl);
  const basePath = url.pathname.replace(/\/+$/u, "");
  url.pathname = `${basePath}${adminPath}`;
  url.search = search;
  return url;
};

const relayToBroker = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  url: URL,
  authorization: string,
  timeoutMs: number,
) => {
  const headers: NodeHttp.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || HUB_ONLY_REQUEST_HEADERS.has(name)) continue;
    headers[name] = value;
  }
  headers["authorization"] = authorization;
  const transport = url.protocol === "https:" ? NodeHttps : NodeHttp;
  const upstream = transport.request(url, { method: request.method, headers }, (message) => {
    if (response.headersSent || response.writableEnded) {
      message.destroy();
      return;
    }
    const responseHeaders: NodeHttp.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(message.headers)) {
      if (value === undefined || HOP_BY_HOP_RESPONSE_HEADERS.has(name)) continue;
      responseHeaders[name] = value;
    }
    responseHeaders["cache-control"] = "no-store";
    response.writeHead(message.statusCode ?? 502, responseHeaders);
    message.on("error", () => response.destroy());
    message.pipe(response);
  });
  upstream.setTimeout(timeoutMs, () => {
    upstream.destroy();
    if (response.headersSent || response.writableEnded) {
      response.destroy();
      return;
    }
    respondJson(response, 504, { error: "SSH broker timed out." });
  });
  upstream.on("error", () => {
    respondJson(response, 502, { error: "SSH broker is unreachable." });
  });
  request.on("error", () => upstream.destroy());
  response.on("close", () => {
    if (!response.writableEnded) upstream.destroy();
  });
  request.pipe(upstream);
};

/** Forwards an admin call with the broker token this Hub keeps to itself. */
const forwardToBroker = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  config: StoredSshBrokerConfig,
  adminPath: string,
  search: string,
  timeoutMs: number,
) => {
  relayToBroker(
    request,
    response,
    brokerAdminUrl(config.brokerUrl, adminPath, search),
    `Bearer ${config.adminToken}`,
    timeoutMs,
  );
};

/** Forwards the caller's own MCP token to `/mcp`; the Hub never substitutes its admin token. */
const forwardMcpToBroker = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  config: StoredSshBrokerConfig,
  authorization: string,
) => {
  relayToBroker(
    request,
    response,
    brokerAdminUrl(config.brokerUrl, "/mcp", ""),
    authorization,
    BROKER_MCP_TIMEOUT_MS,
  );
};

/** A host id the broker can receive as one path segment and nothing else. */
const readHostId = (raw: string): string | null => {
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (id === "" || id.includes("/") || id.includes("\\") || id.includes("..")) return null;
  return id;
};

/** The Hub's own answer for a client that needs this broker's MCP token, never the admin token. */
const serveSshMcpProvision = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  baseDir: string,
  method: string,
): void => {
  if (method !== "GET") {
    respondMethodNotAllowed(response, "GET");
    return;
  }
  const config = effectiveSshBrokerConfig(baseDir);
  const unavailable = (reason: string) => {
    respondJson(response, 200, {
      available: false,
      reason,
      mode: config.mode,
      autoProvisionMcp: config.autoProvisionMcp,
      serverName: HUB_SSH_MCP_SERVER_NAME,
      mcpEndpoint: config.mcpEndpoint,
    });
  };
  if (!config.enabled) {
    unavailable("disabled");
    return;
  }
  const available = (mcpToken: string) => {
    respondJson(response, 200, {
      available: true,
      mode: config.mode,
      autoProvisionMcp: config.autoProvisionMcp,
      serverName: HUB_SSH_MCP_SERVER_NAME,
      mcpEndpoint: config.mcpEndpoint,
      mcpToken,
      tokenFingerprint: sshBrokerTokenFingerprint(mcpToken),
    });
  };
  if (config.mode === "builtin") {
    // No hosts means no SSH work: provisioning would also create the broker's files on a Hub
    // that never added one. Once a host exists, the client gets the token as before.
    if (builtinSshBrokerHostCount(baseDir) === 0) {
      respondJson(response, 200, {
        available: false,
        reason: "no-hosts",
        mode: config.mode,
        autoProvisionMcp: config.autoProvisionMcp,
        serverName: HUB_SSH_MCP_SERVER_NAME,
        mcpEndpoint: config.mcpEndpoint,
        mcpToken: null,
        tokenFingerprint: null,
      });
      return;
    }
    available(getBuiltinSshBroker(baseDir).store.getTokens().mcpToken);
    return;
  }
  if (!isExternalBrokerActive(config)) {
    unavailable("not-configured");
    return;
  }
  // Only a loopback broker writes a token file this Hub can read, and only for its own token.
  const brokerUrl = parseBrokerUrl(config.brokerUrl);
  const mcpToken =
    brokerUrl !== null && isLocalLoopbackHost(brokerUrl.hostname)
      ? findLocalSshBrokerMcpToken(baseDir, config.adminToken)
      : null;
  if (mcpToken === null) {
    unavailable("mcp-token-unavailable");
    return;
  }
  available(mcpToken);
};

/** Rotates the built-in broker's MCP token; the caller reads the new one from provision. */
const serveSshRotateMcpToken = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  baseDir: string,
  method: string,
): void => {
  if (method !== "POST") {
    respondMethodNotAllowed(response, "POST");
    return;
  }
  const config = effectiveSshBrokerConfig(baseDir);
  if (config.mode !== "builtin") {
    respondJson(response, 400, {
      error: "Rotating the MCP token is only supported in built-in broker mode.",
    });
    return;
  }
  if (!config.enabled) {
    respondJson(response, 503, NOT_CONFIGURED);
    return;
  }
  const tokens = getBuiltinSshBroker(baseDir).store.rotateMcpToken();
  respondJson(response, 200, {
    ok: true,
    tokenFingerprint: sshBrokerTokenFingerprint(tokens.mcpToken),
  });
};

const serveSshBrokerRequest = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  baseDir: string,
  pathname: string,
  search: string,
  method: string,
): Promise<void> => {
  const config = effectiveSshBrokerConfig(baseDir);
  const builtin = config.mode === "builtin";
  const active = builtin ? config.enabled : isExternalBrokerActive(config);
  const serveAdmin = (adminPath: string, timeoutMs: number = BROKER_TIMEOUT_MS): Promise<void> =>
    builtin
      ? serveBuiltinSshBrokerAdmin(baseDir, adminPath, search, request, response)
      : Promise.resolve(forwardToBroker(request, response, config, adminPath, search, timeoutMs));

  if (pathname === "/ssh/detect") {
    await serveSshDetect(request, response, baseDir, method);
    return;
  }

  if (pathname === "/ssh/mcp-provision") {
    serveSshMcpProvision(request, response, baseDir, method);
    return;
  }

  if (pathname === "/ssh/rotate-mcp-token") {
    serveSshRotateMcpToken(request, response, baseDir, method);
    return;
  }

  if (pathname === "/ssh/health") {
    if (method !== "GET") {
      respondMethodNotAllowed(response, "GET");
      return;
    }
    if (!active) {
      respondJson(response, 200, { ok: false, configured: false });
      return;
    }
    await serveAdmin("/admin/health");
    return;
  }

  if (pathname === "/ssh/audit") {
    if (method !== "GET") {
      respondMethodNotAllowed(response, "GET");
      return;
    }
    if (!active) {
      respondJson(response, 503, NOT_CONFIGURED);
      return;
    }
    await serveAdmin("/admin/audit");
    return;
  }

  if (pathname === "/ssh/hosts") {
    if (method !== "GET" && method !== "POST") {
      respondMethodNotAllowed(response, "GET, POST");
      return;
    }
    if (!active) {
      // The composer asks for hosts on load; an unconfigured broker is an empty list, not an error.
      if (method === "GET") {
        respondJson(response, 200, { enabled: false, hosts: [] });
        return;
      }
      respondJson(response, 503, NOT_CONFIGURED);
      return;
    }
    await serveAdmin("/admin/hosts");
    return;
  }

  if (pathname === "/ssh/hosts/test" && method === "POST") {
    if (!active) {
      respondJson(response, 503, NOT_CONFIGURED);
      return;
    }
    await serveAdmin("/admin/hosts/test", BROKER_TEST_TIMEOUT_MS);
    return;
  }

  const segments = pathname.split("/");
  if (segments[1] === "ssh" && segments[2] === "hosts" && segments.length > 3) {
    const id = readHostId(segments[3] ?? "");
    if (id === null) {
      respondJson(response, 400, { error: "Invalid host id." });
      return;
    }
    const tail = segments.slice(4);
    const encodedId = encodeURIComponent(id);
    if (tail.length === 0) {
      if (method !== "PUT" && method !== "DELETE") {
        respondMethodNotAllowed(response, "PUT, DELETE");
        return;
      }
      if (!active) {
        respondJson(response, 503, NOT_CONFIGURED);
        return;
      }
      await serveAdmin(`/admin/hosts/${encodedId}`);
      return;
    }
    if (tail.length === 1 && tail[0] === "test") {
      if (method !== "POST") {
        respondMethodNotAllowed(response, "POST");
        return;
      }
      if (!active) {
        respondJson(response, 503, NOT_CONFIGURED);
        return;
      }
      await serveAdmin(`/admin/hosts/${encodedId}/test`, BROKER_TEST_TIMEOUT_MS);
      return;
    }
  }

  respondJson(response, 404, { error: "Unknown hub extension path." });
};

/** Whether a Hub subpath is exactly the MCP passthrough, with no deeper segment or traversal. */
export const isHubSshMcpSubpath = (subpath: string): boolean => {
  const queryIndex = subpath.indexOf("?");
  const pathname = queryIndex === -1 ? subpath : subpath.slice(0, queryIndex);
  return pathname === HUB_SSH_MCP_SUBPATH;
};

/**
 * Answers `/proxy/hub/ssh/mcp` for any client holding the broker's MCP token, with or without a
 * Hub browser session: a remote machine reaches the loopback broker through this Hub's origin.
 * The Hub's own admin token is never part of this path.
 */
export const serveHubSshMcpRequest = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  baseDir: string | undefined,
): Promise<void> => {
  if (baseDir === undefined) {
    respondJson(response, 503, { error: "Hub extensions are not available." });
    return;
  }
  const method = (request.method ?? "GET").toUpperCase();
  if (method !== "POST") {
    respondMethodNotAllowed(response, "POST");
    return;
  }
  const authorization = request.headers["authorization"];
  if (typeof authorization !== "string" || !BEARER_AUTHORIZATION_PATTERN.test(authorization)) {
    respondJson(response, 401, { error: "Missing bearer token." });
    return;
  }
  const config = effectiveSshBrokerConfig(baseDir);
  if (!config.enabled) {
    respondJson(response, 503, NOT_CONFIGURED);
    return;
  }
  if (config.mode === "builtin") {
    const broker = getBuiltinSshBroker(baseDir);
    await handleBrokerMcpRequest(broker.store, broker.executor, request, response);
    return;
  }
  if (!isExternalBrokerActive(config)) {
    respondJson(response, 503, NOT_CONFIGURED);
    return;
  }
  forwardMcpToBroker(request, response, config, authorization);
};

/**
 * Answers `/proxy/hub/*` for a browser that already presented this Hub's session cookie.
 * `baseDir` is the caller's own persistence root; without one nothing here can be stored.
 */
export const serveHubExtensionRequest = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  baseDir: string | undefined,
  subpath: string,
): Promise<void> => {
  if (baseDir === undefined) {
    respondJson(response, 503, { error: "Hub extensions are not available." });
    return;
  }
  const queryIndex = subpath.indexOf("?");
  const pathname = queryIndex === -1 ? subpath : subpath.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : subpath.slice(queryIndex);
  const method = (request.method ?? "GET").toUpperCase();
  if (pathname === "/profile") {
    await serveProfile(request, response, baseDir, method);
    return;
  }
  if (pathname === "/ssh/config") {
    await serveSshConfig(request, response, baseDir, method);
    return;
  }
  await serveSshBrokerRequest(request, response, baseDir, pathname, search, method);
};
