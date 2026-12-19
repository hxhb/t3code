// The Hub's own extensions, reached through the peer proxy's outermost listener.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as HubExtensions from "./HubExtensions.ts";
import * as PeerReverseProxy from "./PeerReverseProxy.ts";

interface Fetched {
  readonly statusCode: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

interface BrokerRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

const servers: Array<NodeHttp.Server> = [];
const sockets: Array<NodeNet.Socket> = [];
const baseDirs: Array<string> = [];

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

function request(
  port: number,
  method: string,
  path: string,
  options: { readonly headers?: Record<string, string>; readonly body?: string } = {},
): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(options.body);
    const headers: Record<string, string> = { ...options.headers };
    if (payload !== undefined) headers["content-length"] = String(payload.length);
    const outgoing = NodeHttp.request(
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
    outgoing.on("error", reject);
    if (payload !== undefined) outgoing.write(payload);
    outgoing.end();
  });
}

/** This Hub: the proxy answers `/proxy/hub/*` first, then T3 Code's listener takes every other path. */
async function serveHub(baseDir: string | undefined): Promise<number> {
  const bridge = PeerReverseProxy.createPeerReverseProxyBridge();
  bridge.setRuntime({
    baseDir,
    authenticateCookie: async (incoming) => incoming.headers.cookie === "sid=hub",
    resolvePeerOrigin: async () => null,
  });
  const server = PeerReverseProxy.attachPeerReverseProxy(NodeHttp.createServer(), bridge, {
    T3CODE_PEER_PROXY: "1",
  });
  server.on("request", (_incoming, response) => {
    response.writeHead(418, { "content-type": "text/plain" });
    response.end("native");
  });
  return listen(server);
}

/** A local t3-ssh-broker: it records what reached it and answers `/admin/*` itself. */
async function serveBroker(): Promise<{ origin: string; requests: Array<BrokerRequest> }> {
  const requests: Array<BrokerRequest> = [];
  const server = NodeHttp.createServer((incoming, response) => {
    void readBody(incoming)
      .then((body) => {
        requests.push({
          method: incoming.method ?? "",
          url: incoming.url ?? "",
          headers: incoming.headers,
          body,
        });
        response.writeHead(incoming.method === "POST" ? 201 : 200, {
          "content-type": "application/json",
        });
        response.end(JSON.stringify({ path: incoming.url ?? "" }));
      })
      .catch(() => response.destroy());
  });
  const port = await listen(server);
  return { origin: `http://127.0.0.1:${port}`, requests };
}

function makeBaseDir(): string {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hub-extensions-"));
  baseDirs.push(baseDir);
  return baseDir;
}

const sessionHeaders = { cookie: "sid=hub" };

afterEach(async () => {
  for (const baseDir of baseDirs.splice(0))
    NodeFS.rmSync(baseDir, { recursive: true, force: true });
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("hub extensions", () => {
  it("asks for a hub browser session before answering anything", async () => {
    const port = await serveHub(makeBaseDir());

    expect((await request(port, "GET", "/proxy/hub/profile")).statusCode).toBe(401);
    expect((await request(port, "GET", "/proxy/hub/ssh/config")).statusCode).toBe(401);
    expect(
      (await request(port, "GET", "/proxy/hub/profile", { headers: sessionHeaders })).statusCode,
    ).toBe(200);
  });

  it("stores the shared profile and refuses a stale revision", async () => {
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);

    const missing = await request(port, "GET", "/proxy/hub/profile", { headers: sessionHeaders });
    expect(missing.statusCode).toBe(200);
    expect(JSON.parse(missing.body)).toEqual({ exists: false, profile: null });

    const saved = await request(port, "PUT", "/proxy/hub/profile", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        clientSettings: { themeMode: "dark" },
        theme: { background: "#000000" },
        sharedServerSettings: { autoStart: true },
      }),
    });
    expect(saved.statusCode).toBe(200);
    const savedBody = JSON.parse(saved.body) as {
      exists: boolean;
      profile: HubExtensions.HubProfileDocument;
    };
    expect(savedBody.exists).toBe(true);
    expect(savedBody.profile.revision).toBe(1);
    expect(savedBody.profile.clientSettings).toEqual({ themeMode: "dark" });
    expect(savedBody.profile.theme).toEqual({ background: "#000000" });
    expect(savedBody.profile.sharedServerSettings).toEqual({ autoStart: true });

    const stored = await request(port, "GET", "/proxy/hub/profile", { headers: sessionHeaders });
    expect(JSON.parse(stored.body).profile.revision).toBe(1);

    const conflict = await request(port, "PUT", "/proxy/hub/profile", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: 0, theme: { background: "#111111" } }),
    });
    expect(conflict.statusCode).toBe(409);
    const conflictBody = JSON.parse(conflict.body) as {
      error: string;
      profile: HubExtensions.HubProfileDocument;
    };
    expect(conflictBody.error).toBe("Profile has been updated by another client.");
    expect(conflictBody.profile.revision).toBe(1);
    expect(conflictBody.profile.theme).toEqual({ background: "#000000" });

    const updated = await request(port, "PUT", "/proxy/hub/profile", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: 1, theme: { background: "#111111" } }),
    });
    expect(updated.statusCode).toBe(200);
    expect(JSON.parse(updated.body).profile.revision).toBe(2);
    expect(JSON.parse(updated.body).profile.theme).toEqual({ background: "#111111" });
  });

  it("keeps the ssh broker token write-only in a 0600 file", async () => {
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);

    const publicTarget = await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, brokerUrl: "http://8.8.8.8:3790", adminToken: "x" }),
    });
    expect(publicTarget.statusCode).toBe(400);
    expect(NodeFS.existsSync(NodePath.join(baseDir, HubExtensions.HUB_SSH_BROKER_FILE_NAME))).toBe(
      false,
    );

    const saved = await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        brokerUrl: "http://127.0.0.1:3790",
        adminToken: "admin-secret",
        mcpEndpoint: "http://100.64.0.5:3790/mcp",
      }),
    });
    expect(saved.statusCode).toBe(200);
    expect(JSON.parse(saved.body)).toEqual({
      enabled: true,
      brokerUrl: "http://127.0.0.1:3790",
      hasAdminToken: true,
      mcpEndpoint: "http://100.64.0.5:3790/mcp",
    });

    const read = await request(port, "GET", "/proxy/hub/ssh/config", { headers: sessionHeaders });
    expect(read.body.includes("admin-secret")).toBe(false);
    expect(JSON.parse(read.body).hasAdminToken).toBe(true);

    const file = NodePath.join(baseDir, HubExtensions.HUB_SSH_BROKER_FILE_NAME);
    expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(NodeFS.readFileSync(file, "utf8")).adminToken).toBe("admin-secret");

    const partial = await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(partial.statusCode).toBe(200);
    expect(JSON.parse(partial.body)).toEqual({
      enabled: false,
      brokerUrl: "http://127.0.0.1:3790",
      hasAdminToken: true,
      mcpEndpoint: "http://100.64.0.5:3790/mcp",
    });

    const cleared = await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ adminToken: "" }),
    });
    expect(cleared.statusCode).toBe(200);
    expect(JSON.parse(cleared.body).hasAdminToken).toBe(false);
  });

  it("reports an unconfigured broker as empty instead of an error", async () => {
    const port = await serveHub(makeBaseDir());

    const hosts = await request(port, "GET", "/proxy/hub/ssh/hosts", { headers: sessionHeaders });
    expect(hosts.statusCode).toBe(200);
    expect(JSON.parse(hosts.body)).toEqual({ enabled: false, hosts: [] });

    const health = await request(port, "GET", "/proxy/hub/ssh/health", { headers: sessionHeaders });
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: false, configured: false });

    const create = await request(port, "POST", "/proxy/hub/ssh/hosts", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "box" }),
    });
    expect(create.statusCode).toBe(503);
  });

  it("forwards admin calls with the broker token and without the browser's cookie", async () => {
    const broker = await serveBroker();
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);
    await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, brokerUrl: broker.origin, adminToken: "broker-token" }),
    });

    const hosts = await request(port, "GET", "/proxy/hub/ssh/hosts", { headers: sessionHeaders });
    expect(hosts.statusCode).toBe(200);
    expect(JSON.parse(hosts.body)).toEqual({ path: "/admin/hosts" });

    const created = await request(port, "POST", "/proxy/hub/ssh/hosts", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "box" }),
    });
    expect(created.statusCode).toBe(201);

    const updated = await request(port, "PUT", "/proxy/hub/ssh/hosts/box-1", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "renamed" }),
    });
    expect(updated.statusCode).toBe(200);

    const tested = await request(port, "POST", "/proxy/hub/ssh/hosts/box-1/test", {
      headers: sessionHeaders,
    });
    expect(tested.statusCode).toBe(201);

    const removed = await request(port, "DELETE", "/proxy/hub/ssh/hosts/box-1", {
      headers: sessionHeaders,
    });
    expect(removed.statusCode).toBe(200);

    const audit = await request(port, "GET", "/proxy/hub/ssh/audit?limit=50", {
      headers: sessionHeaders,
    });
    expect(audit.statusCode).toBe(200);

    const health = await request(port, "GET", "/proxy/hub/ssh/health", { headers: sessionHeaders });
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ path: "/admin/health" });

    expect(broker.requests.map((received) => `${received.method} ${received.url}`)).toEqual([
      "GET /admin/hosts",
      "POST /admin/hosts",
      "PUT /admin/hosts/box-1",
      "POST /admin/hosts/box-1/test",
      "DELETE /admin/hosts/box-1",
      "GET /admin/audit?limit=50",
      "GET /admin/health",
    ]);
    for (const received of broker.requests) {
      expect(received.headers.authorization).toBe("Bearer broker-token");
      expect(received.headers.cookie).toBeUndefined();
      expect(received.headers.host).toBe(new URL(broker.origin).host);
    }
    expect(broker.requests[1]?.body).toBe(JSON.stringify({ name: "box" }));

    const traversal = await request(port, "POST", "/proxy/hub/ssh/hosts/..%2F..%2Fadmin/test", {
      headers: sessionHeaders,
    });
    expect(traversal.statusCode).toBe(400);
    const literalTraversal = await request(port, "PUT", "/proxy/hub/ssh/hosts/../admin", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(literalTraversal.statusCode).toBe(400);
    expect(broker.requests).toHaveLength(7);
  });

  it("answers 503 until the runtime knows where the hub stores its state", async () => {
    const port = await serveHub(undefined);

    const response = await request(port, "GET", "/proxy/hub/profile", { headers: sessionHeaders });
    expect(response.statusCode).toBe(503);
  });
});
