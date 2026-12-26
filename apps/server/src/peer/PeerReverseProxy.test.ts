// Exercise the peer proxy at the raw Node HTTP boundary, before Effect attaches its handlers.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as PeerReverseProxy from "./PeerReverseProxy.ts";

interface ReceivedRequest {
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

interface Spoke {
  readonly origin: string;
  readonly requests: Array<ReceivedRequest>;
  readonly upgrades: Array<ReceivedRequest>;
}

const servers: Array<NodeHttp.Server> = [];
const sockets: Array<NodeNet.Socket> = [];

function listen(server: NodeHttp.Server): Promise<number> {
  servers.push(server);
  server.on("connection", (socket) => sockets.push(socket));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port));
  });
}

function readBody(request: NodeHttp.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("error", reject);
    request.on("end", () => resolve(body));
  });
}

/** A linked environment: it records what reached it and answers from `respond`. */
async function serveSpoke(
  respond: (request: ReceivedRequest) => Reply,
  upgradeHeaders: Record<string, string> = {},
): Promise<Spoke> {
  const requests: Array<ReceivedRequest> = [];
  const upgrades: Array<ReceivedRequest> = [];
  const server = NodeHttp.createServer((request, response) => {
    void readBody(request)
      .then((body) => {
        const received = { url: request.url ?? "", headers: request.headers, body };
        requests.push(received);
        const reply = respond(received);
        response.writeHead(reply.status, reply.headers);
        response.end(reply.body);
      })
      .catch(() => response.destroy());
  });
  server.on("upgrade", (request, socket) => {
    upgrades.push({ url: request.url ?? "", headers: request.headers, body: "" });
    // One write, so the greeting arrives as the upgrade's trailing head.
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: saw-the-handshake\r\n" +
        Object.entries(upgradeHeaders)
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join("") +
        "\r\nWELCOME",
    );
    socket.on("data", (chunk) => socket.write(chunk));
  });
  const port = await listen(server);
  return { origin: `http://127.0.0.1:${port}`, requests, upgrades };
}

/** This environment: the proxy answers first, then T3 Code's own listener takes every other path. */
async function serveHub(
  bridge: PeerReverseProxy.PeerReverseProxyBridge,
  env: Readonly<Record<string, string | undefined>> = { T3CODE_PEER_PROXY: "1" },
): Promise<number> {
  const server = PeerReverseProxy.attachPeerReverseProxy(NodeHttp.createServer(), bridge, env);
  server.on("request", (_request, response) => {
    response.writeHead(418, { "content-type": "text/plain" });
    response.end("native");
  });
  // Effect registers its own upgrade listener after this one; a proxied upgrade must not reach it.
  server.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 400 Native\r\nContent-Length: 0\r\n\r\n");
  });
  return listen(server);
}

interface RuntimeOverrides {
  readonly authenticateCookie?: PeerReverseProxy.PeerReverseProxyRuntime["authenticateCookie"];
  readonly authenticateHubSession?: PeerReverseProxy.PeerReverseProxyRuntime["authenticateHubSession"];
  readonly resolvePeerOrigin?: PeerReverseProxy.PeerReverseProxyRuntime["resolvePeerOrigin"];
  readonly baseDir?: string;
}

function bridgeFor(overrides: RuntimeOverrides = {}): PeerReverseProxy.PeerReverseProxyBridge {
  const bridge = PeerReverseProxy.createPeerReverseProxyBridge();
  bridge.setRuntime({
    authenticateCookie: overrides.authenticateCookie ?? (async () => true),
    ...(overrides.authenticateHubSession !== undefined
      ? { authenticateHubSession: overrides.authenticateHubSession }
      : {}),
    resolvePeerOrigin: overrides.resolvePeerOrigin ?? (async () => null),
    ...(overrides.baseDir !== undefined ? { baseDir: overrides.baseDir } : {}),
  });
  return bridge;
}

interface Fetched {
  readonly statusCode: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

function fetchFrom(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
  body?: string,
): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.request(
      { host: "127.0.0.1", port, path, method, agent: false, headers },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("error", reject);
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () =>
          resolve({ statusCode: response.statusCode ?? 0, headers: response.headers, body }),
        );
      },
    );
    request.on("error", reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function connectFor(port: number, path: string, headers: Record<string, string>) {
  const client = NodeNet.connect(port, "127.0.0.1");
  sockets.push(client);
  let received = "";
  const text = Promise.withResolvers<string>();
  client.setEncoding("utf8");
  client.on("data", (chunk: string) => {
    received += chunk;
    text.resolve(received);
  });
  client.on("error", () => {});
  client.write(
    [
      `GET ${path} HTTP/1.1`,
      "Host: hub",
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Key: test-key",
      "Sec-WebSocket-Version: 13",
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      "",
      "",
    ].join("\r\n"),
  );
  return { client, read: () => received, first: () => text.promise };
}

/** Resolves the next time the connection's text holds `needle`, or fails when it closes first. */
function waitForText(read: () => string, needle: string, socket: NodeNet.Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      socket.off("data", check);
      socket.off("close", fail);
      socket.off("error", fail);
    };
    const check = () => {
      if (!read().includes(needle)) return;
      stop();
      resolve();
    };
    const fail = () => {
      stop();
      reject(new Error(`The connection closed before "${needle}".`));
    };
    socket.on("data", check);
    socket.on("close", fail);
    socket.on("error", fail);
    check();
  });
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("parsePeerProxyRequestUrl", () => {
  it("reads the environment and the path it targets", () => {
    expect(
      PeerReverseProxy.parsePeerProxyRequestUrl("/proxy/env/env-1/api/threads?limit=5"),
    ).toEqual({
      kind: "proxy",
      environmentId: "env-1",
      upstreamPath: "/api/threads?limit=5",
    });
    expect(PeerReverseProxy.parsePeerProxyRequestUrl("/proxy/env/env-1")).toEqual({
      kind: "proxy",
      environmentId: "env-1",
      upstreamPath: "/",
    });
    expect(PeerReverseProxy.parsePeerProxyRequestUrl("/proxy/env/_enabled")).toEqual({
      kind: "probe",
    });
  });

  it("refuses a target that would address another environment, and every other path", () => {
    expect(PeerReverseProxy.parsePeerProxyRequestUrl("/proxy/env/a/proxy/env/b/x")).toEqual({
      kind: "loop",
    });
    expect(PeerReverseProxy.parsePeerProxyRequestUrl("/proxy/env/%2E%2E/x")).toBeNull();
    expect(PeerReverseProxy.parsePeerProxyRequestUrl("/proxy/env/env-1//other/api")).toBeNull();
    expect(PeerReverseProxy.parsePeerProxyRequestUrl("/proxy/env/env-1/\\other/api")).toBeNull();
    expect(PeerReverseProxy.parsePeerProxyRequestUrl("/proxy/env/")).toBeNull();
    expect(PeerReverseProxy.parsePeerProxyRequestUrl("/api/threads")).toBeNull();
  });
});

describe("attachPeerReverseProxy", () => {
  it("leaves every path to T3 Code when the flag is off", async () => {
    const port = await serveHub(bridgeFor(), {});

    expect((await fetchFrom(port, "/proxy/env/env-1/api")).statusCode).toBe(418);
    expect((await fetchFrom(port, "/api/threads")).statusCode).toBe(418);
    const upgrade = await connectFor(port, "/proxy/env/env-1/ws", {}).first();
    expect(upgrade.startsWith("HTTP/1.1 400 Native")).toBe(true);
  });

  it("answers only a hub browser session", async () => {
    const port = await serveHub(bridgeFor({ authenticateCookie: async () => false }));

    const response = await fetchFrom(port, "/proxy/env/env-1/api", { cookie: "sid=hub" });
    expect(response.statusCode).toBe(401);
    expect(response.headers["content-type"]).toContain("application/json");

    const upgrade = await connectFor(port, "/proxy/env/env-1/ws", { Cookie: "sid=hub" }).first();
    expect(upgrade.startsWith("HTTP/1.1 401 Unauthorized")).toBe(true);
  });

  it("limits the Desktop bridge to SSH, preserving session checks and MCP isolation", async () => {
    const port = await serveHub(
      bridgeFor({
        authenticateHubSession: async (request) =>
          request.headers.authorization === "Bearer desktop" ? new Set() : null,
      }),
      { T3CODE_DESKTOP_SSH: "1" },
    );
    const path = "/proxy/hub/ssh/_enabled";
    const headers = { origin: "t3code://app", authorization: "Bearer desktop" };
    expect((await fetchFrom(port, path, { cookie: "sid=hub" })).statusCode).toBe(401);
    expect((await fetchFrom(port, path, { authorization: "Bearer wrong" })).statusCode).toBe(401);
    expect((await fetchFrom(port, path, headers)).statusCode).toBe(200);
    const preflight = await fetchFrom(port, path, { origin: headers.origin }, "OPTIONS");
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(headers.origin);
    const foreign = await fetchFrom(port, path, { origin: "https://example.org" }, "OPTIONS");
    expect(foreign.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await fetchFrom(port, "/proxy/hub/ssh/config", headers)).statusCode).toBe(403);
    expect(
      (await fetchFrom(port, "/proxy/hub/ssh/mcp", headers, "OPTIONS")).headers[
        "access-control-allow-origin"
      ],
    ).toBeUndefined();
    for (const route of ["/proxy/hub/profile", "/proxy/env/_enabled", "/proxy/env/other/api"]) {
      expect((await fetchFrom(port, route, headers)).statusCode).toBe(418);
    }
  });

  it("reports the proxy as enabled to a signed-in browser", async () => {
    const port = await serveHub(bridgeFor());

    const response = await fetchFrom(port, "/proxy/env/_enabled", { cookie: "sid=hub" });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ enabled: true });
  });

  it("refuses a path that would proxy through this proxy again", async () => {
    const port = await serveHub(bridgeFor());

    const response = await fetchFrom(port, "/proxy/env/a/proxy/env/b/x", {
      cookie: "sid=hub",
    });
    expect(response.statusCode).toBe(400);
  });

  it("forwards to the linked environment without the hub's cookie", async () => {
    const spoke = await serveSpoke(() => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"answer":42}',
    }));
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => spoke.origin }));

    const response = await fetchFrom(port, "/proxy/env/env-1/api/threads?limit=5", {
      cookie: "sid=hub",
      authorization: "Bearer spoke-token",
      accept: "application/json",
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('{"answer":42}');
    const received = spoke.requests[0];
    expect(received?.url).toBe("/api/threads?limit=5");
    expect(received?.headers.authorization).toBe("Bearer spoke-token");
    expect(received?.headers.accept).toBe("application/json");
    expect(received?.headers.cookie).toBeUndefined();
  });

  it("forwards a git history POST body and the environment's bearer", async () => {
    const spoke = await serveSpoke(() => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"commits":[],"hasMore":false}',
    }));
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => spoke.origin }));
    const body = JSON.stringify({ cwd: "/work/repo", branch: "main", offset: 50 });

    const response = await fetchFrom(
      port,
      "/proxy/env/env-1/api/git-history",
      {
        cookie: "sid=hub",
        authorization: "Bearer environment-token",
        "content-type": "application/json",
      },
      "POST",
      body,
    );

    expect(response.statusCode).toBe(200);
    const received = spoke.requests[0];
    expect(received?.url).toBe("/api/git-history");
    expect(received?.headers.authorization).toBe("Bearer environment-token");
    expect(received?.headers.cookie).toBeUndefined();
    expect(received?.body).toBe(body);
  });

  it("answers 502 when the linked environment does not resolve", async () => {
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => null }));

    expect((await fetchFrom(port, "/proxy/env/env-1/api")).statusCode).toBe(502);
  });

  it("keeps a streamed response open after the peer's connection is established", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const finish = Promise.withResolvers<void>();
      const server = NodeHttp.createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("data: first\n\n");
        void finish.promise.then(() => response.end("data: second\n\n"));
      });
      const origin = `http://127.0.0.1:${await listen(server)}`;
      const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => origin }));

      let body = "";
      const firstChunk = Promise.withResolvers<void>();
      const complete = new Promise<void>((resolve, reject) => {
        const outgoing = NodeHttp.request(
          {
            host: "127.0.0.1",
            port,
            path: "/proxy/env/env-1/api/events",
            agent: false,
            headers: { cookie: "sid=hub" },
          },
          (response) => {
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
              if (body.includes("first")) firstChunk.resolve();
            });
            response.on("end", () => resolve());
            response.on("error", reject);
          },
        );
        outgoing.on("error", reject);
        outgoing.end();
      });

      await firstChunk.promise;
      // Past the old idle timeout: a stream that is merely quiet must not be cut.
      await vi.advanceTimersByTimeAsync(45_000);
      expect(body).toBe("data: first\n\n");
      finish.resolve();
      await complete;
      expect(body).toBe("data: first\n\ndata: second\n\n");
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards a signed asset without the hub cookie and nothing else", async () => {
    const spoke = await serveSpoke((request) => ({
      status: 200,
      headers: { "content-type": "text/css" },
      body: request.url,
    }));
    const port = await serveHub(
      bridgeFor({
        authenticateCookie: async () => false,
        resolvePeerOrigin: async () => spoke.origin,
      }),
    );

    const asset = await fetchFrom(port, "/proxy/env/env-1/api/assets/signed-token/style.css?v=1");
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe("/api/assets/signed-token/style.css?v=1");
    expect(spoke.requests[0]?.headers.cookie).toBeUndefined();

    expect((await fetchFrom(port, "/proxy/env/env-1/api/threads")).statusCode).toBe(401);
    expect((await fetchFrom(port, "/proxy/env/env-1/api/assets/signed-token")).statusCode).toBe(
      401,
    );
    expect(
      (
        await fetchFrom(
          port,
          "/proxy/env/env-1/api/assets/signed-token/style.css",
          {},
          "POST",
          "{}",
        )
      ).statusCode,
    ).toBe(401);
  });

  it("keeps peer redirects under the peer's proxy prefix", async () => {
    let spokeOrigin = "";
    const spoke = await serveSpoke((request) => {
      if (request.url === "/same-origin") {
        return {
          status: 307,
          headers: { location: `${spokeOrigin}/next?y=2#done` },
          body: "",
        };
      }
      if (request.url === "/external") {
        return {
          status: 302,
          headers: { location: "https://accounts.example.com/oauth?state=1" },
          body: "",
        };
      }
      return { status: 302, headers: { location: "/connect-agent?x=1" }, body: "" };
    });
    spokeOrigin = spoke.origin;
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => spoke.origin }));

    const relative = await fetchFrom(port, "/proxy/env/env-1/relative");
    expect(relative.statusCode).toBe(302);
    expect(relative.headers.location).toBe("/proxy/env/env-1/connect-agent?x=1");

    const sameOrigin = await fetchFrom(port, "/proxy/env/env-1/same-origin");
    expect(sameOrigin.statusCode).toBe(307);
    expect(sameOrigin.headers.location).toBe("/proxy/env/env-1/next?y=2#done");

    const external = await fetchFrom(port, "/proxy/env/env-1/external");
    expect(external.headers.location).toBe("https://accounts.example.com/oauth?state=1");
  });

  it("does not carry the hub's reverse proxy headers to the peer", async () => {
    const spoke = await serveSpoke(() => ({ status: 200, headers: {}, body: "ok" }));
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => spoke.origin }));

    await fetchFrom(port, "/proxy/env/env-1/api", {
      cookie: "sid=hub",
      forwarded: "for=203.0.113.1;proto=https",
      "x-forwarded-for": "203.0.113.1",
      "x-forwarded-host": "hub.example.com",
      "x-forwarded-proto": "https",
      "cf-ray": "8f00-SHA",
    });

    const headers = spoke.requests[0]?.headers ?? {};
    for (const name of [
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "cf-ray",
    ]) {
      expect({ name, value: headers[name] }).toEqual({ name, value: undefined });
    }
  });

  it("rewrites the descriptor so the browser renews tokens the way it always does", async () => {
    const descriptor = {
      environmentId: "peer-1",
      capabilities: { accessTokenRenewal: true, terminals: true },
    };
    const spoke = await serveSpoke(() => ({
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "max-age=60" },
      body: JSON.stringify(descriptor),
    }));
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => spoke.origin }));

    const response = await fetchFrom(port, "/proxy/env/env-1/.well-known/t3/environment", {
      cookie: "sid=hub",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as {
      capabilities: { accessTokenRenewal: boolean; terminals: boolean };
    };
    expect(body.capabilities.accessTokenRenewal).toBe(false);
    expect(body.capabilities.terminals).toBe(true);
    expect(response.headers["content-length"]).toBe(String(Buffer.byteLength(response.body)));
    expect(spoke.requests[0]?.headers["accept-encoding"]).toBe("identity");
  });

  it("carries a websocket upgrade and its frames both ways", async () => {
    const spoke = await serveSpoke(() => ({
      status: 200,
      headers: {},
      body: "",
    }));
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => spoke.origin }));

    const connection = connectFor(port, "/proxy/env/env-1/ws?wsTicket=ticket", {
      Cookie: "sid=hub",
      Authorization: "Bearer spoke-token",
    });
    await waitForText(connection.read, "WELCOME", connection.client);
    connection.client.write("PING");
    await waitForText(connection.read, "PING", connection.client);

    expect(connection.read().startsWith("HTTP/1.1 101 Switching Protocols")).toBe(true);
    expect(spoke.upgrades[0]?.url).toBe("/ws?wsTicket=ticket");
    expect(spoke.upgrades[0]?.headers.authorization).toBe("Bearer spoke-token");
    expect(spoke.upgrades[0]?.headers.cookie).toBeUndefined();
  });

  it("requires settings and provider scopes for hub extensions", async () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-peer-proxy-scope-"));
    try {
      const headers = { cookie: "sid=hub" };
      const readOnly = new Set<AuthEnvironmentScope>(["orchestration:read"]);
      const port = await serveHub(
        bridgeFor({ baseDir, authenticateHubSession: async () => readOnly }),
      );

      expect((await fetchFrom(port, "/proxy/hub/profile", headers)).statusCode).toBe(200);
      expect((await fetchFrom(port, "/proxy/hub/ssh/hosts", headers)).statusCode).toBe(200);
      expect((await fetchFrom(port, "/proxy/hub/ssh/health", headers)).statusCode).toBe(403);
      const denied = await fetchFrom(
        port,
        "/proxy/hub/profile",
        { ...headers, "content-type": "application/json" },
        "PUT",
        "{}",
      );
      expect(denied.statusCode).toBe(403);

      const full = new Set<AuthEnvironmentScope>(["settings:write", "providers:manage"]);
      const fullPort = await serveHub(
        bridgeFor({ baseDir, authenticateHubSession: async () => full }),
      );
      expect((await fetchFrom(fullPort, "/proxy/hub/profile", headers)).statusCode).toBe(200);
      expect((await fetchFrom(fullPort, "/proxy/hub/ssh/health", headers)).statusCode).toBe(200);
    } finally {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("strips set-cookie from proxied responses and upgrades", async () => {
    const spoke = await serveSpoke(
      () => ({
        status: 200,
        headers: { "content-type": "text/plain", "set-cookie": "peer=1" },
        body: "ok",
      }),
      { "Set-Cookie": "peer=1" },
    );
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => spoke.origin }));

    const response = await fetchFrom(port, "/proxy/env/env-1/api", { cookie: "sid=hub" });
    expect(response.headers["set-cookie"]).toBeUndefined();

    const connection = connectFor(port, "/proxy/env/env-1/ws", { Cookie: "sid=hub" });
    await waitForText(connection.read, "WELCOME", connection.client);
    expect(connection.read().toLowerCase()).not.toContain("set-cookie");
  });

  it("cleans up a non-101 upgrade response instead of forwarding chunk framing", async () => {
    const server = NodeHttp.createServer();
    server.on("upgrade", (_request, socket) => {
      socket.write(
        "HTTP/1.1 403 Forbidden\r\n" +
          "Transfer-Encoding: chunked\r\n" +
          "Set-Cookie: peer=1\r\n" +
          "Content-Type: text/plain\r\n\r\n" +
          "7\r\nblocked\r\n0\r\n\r\n",
      );
      socket.end();
    });
    const origin = `http://127.0.0.1:${await listen(server)}`;
    const port = await serveHub(bridgeFor({ resolvePeerOrigin: async () => origin }));

    const connection = connectFor(port, "/proxy/env/env-1/ws", { Cookie: "sid=hub" });
    await waitForText(connection.read, "blocked", connection.client);
    expect(connection.read()).toContain("HTTP/1.1 403 Forbidden");
    expect(connection.read().toLowerCase()).not.toContain("transfer-encoding");
    expect(connection.read().toLowerCase()).not.toContain("set-cookie");
  });
});

describe("allowsPrivateHttpPeerLink", () => {
  it("refuses private plain http by default", () => {
    for (const hostname of ["100.64.0.17", "172.23.179.196", "192.168.1.10"]) {
      expect(PeerReverseProxy.allowsPrivateHttpPeerLink(hostname, {})).toBe(false);
    }
  });

  it("allows private plain http when the reverse proxy is enabled", () => {
    const env = { T3CODE_PEER_PROXY: "1" };
    for (const hostname of ["100.64.0.17", "172.23.179.196", "192.168.1.10", "10.0.0.5"]) {
      expect(PeerReverseProxy.allowsPrivateHttpPeerLink(hostname, env)).toBe(true);
    }
  });

  it("allows private plain http when explicitly permitted", () => {
    const env = { T3CODE_ALLOW_PRIVATE_HTTP_PEER_LINKS: "1" };
    for (const hostname of ["100.64.0.17", "172.23.179.196", "192.168.1.10", "10.0.0.5"]) {
      expect(PeerReverseProxy.allowsPrivateHttpPeerLink(hostname, env)).toBe(true);
    }
  });

  it("still refuses public hosts when enabled", () => {
    const env = { T3CODE_PEER_PROXY: "1" };
    for (const hostname of ["8.8.8.8", "example.com"]) {
      expect(PeerReverseProxy.allowsPrivateHttpPeerLink(hostname, env)).toBe(false);
    }
  });

  it("refuses link-local and unspecified peers even when enabled", () => {
    const env = { T3CODE_PEER_PROXY: "1" };
    for (const hostname of ["169.254.169.254", "fe80::1", "[fe80::1]", "0.0.0.0", "::", "[::]"]) {
      expect({
        hostname,
        allowed: PeerReverseProxy.allowsPrivateHttpPeerLink(hostname, env),
      }).toEqual({ hostname, allowed: false });
    }
    for (const hostname of ["192.168.1.10", "100.64.0.1", "10.0.0.5"]) {
      expect({
        hostname,
        allowed: PeerReverseProxy.allowsPrivateHttpPeerLink(hostname, env),
      }).toEqual({ hostname, allowed: true });
    }
  });
});
