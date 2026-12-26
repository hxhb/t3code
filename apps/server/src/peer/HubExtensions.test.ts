// The Hub's own extensions, reached through the peer proxy's outermost listener.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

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

/** A loopback t3-ssh-broker that answers /admin/health only for the token it was started with. */
async function serveHealthBroker(options: {
  readonly adminToken: string;
  readonly health?: Record<string, unknown>;
}): Promise<{ origin: string; requests: Array<BrokerRequest> }> {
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
        if (incoming.headers.authorization !== `Bearer ${options.adminToken}`) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(options.health ?? { ok: true, hostCount: 2, version: "1" }));
      })
      .catch(() => response.destroy());
  });
  const port = await listen(server);
  return { origin: `http://127.0.0.1:${port}`, requests };
}

/** A port on this machine that nothing is listening on any more. */
async function closedPort(): Promise<number> {
  const server = NodeHttp.createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const index = servers.indexOf(server);
  if (index !== -1) servers.splice(index, 1);
  return port;
}

function writeSshBrokerConfig(baseDir: string, config: Record<string, unknown>): void {
  NodeFS.writeFileSync(
    NodePath.join(baseDir, HubExtensions.HUB_SSH_BROKER_FILE_NAME),
    JSON.stringify(config),
    { mode: 0o600 },
  );
}

function writeBrokerTokens(baseDir: string, adminToken: string, mcpToken: string): void {
  const directory = NodePath.join(baseDir, "ssh-broker");
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(directory, "tokens.json"),
    JSON.stringify({ adminToken, mcpToken }),
    { mode: 0o600 },
  );
}

const DETECT_ADMIN_TOKEN = "0123456789abcdef".repeat(4);
const DETECT_MCP_TOKEN = "fedcba9876543210".repeat(4);

function makeBaseDir(): string {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hub-extensions-"));
  baseDirs.push(baseDir);
  return baseDir;
}

function writeFakeSsh(script: string): string {
  const binary = NodePath.join(makeBaseDir(), "fake-ssh");
  NodeFS.writeFileSync(binary, `#!/bin/sh\n${script}`, { mode: 0o755 });
  return binary;
}

const sessionHeaders = { cookie: "sid=hub" };

afterEach(async () => {
  HubExtensions.__clearBuiltinSshBrokersForTests();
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
      body: JSON.stringify({
        mode: "external",
        enabled: true,
        brokerUrl: "http://8.8.8.8:3790",
        adminToken: "x",
      }),
    });
    expect(publicTarget.statusCode).toBe(400);
    expect(NodeFS.existsSync(NodePath.join(baseDir, HubExtensions.HUB_SSH_BROKER_FILE_NAME))).toBe(
      false,
    );

    const saved = await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "external",
        enabled: true,
        brokerUrl: "http://127.0.0.1:3790",
        adminToken: "admin-secret",
        mcpEndpoint: "http://100.64.0.5:3790/mcp",
      }),
    });
    expect(saved.statusCode).toBe(200);
    expect(JSON.parse(saved.body)).toEqual({
      mode: "external",
      enabled: true,
      brokerUrl: "http://127.0.0.1:3790",
      hasAdminToken: true,
      hasMcpToken: false,
      mcpEndpoint: "http://100.64.0.5:3790/mcp",
      autoProvisionMcp: true,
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
      mode: "external",
      enabled: false,
      brokerUrl: "http://127.0.0.1:3790",
      hasAdminToken: true,
      hasMcpToken: false,
      mcpEndpoint: "http://100.64.0.5:3790/mcp",
      autoProvisionMcp: true,
    });

    const cleared = await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ adminToken: "" }),
    });
    expect(cleared.statusCode).toBe(200);
    expect(JSON.parse(cleared.body).hasAdminToken).toBe(false);
  });

  it("enables the built-in broker by default", async () => {
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);

    const config = await request(port, "GET", "/proxy/hub/ssh/config", { headers: sessionHeaders });
    expect(config.statusCode).toBe(200);
    expect(JSON.parse(config.body)).toEqual({
      mode: "builtin",
      enabled: true,
      brokerUrl: "",
      hasAdminToken: false,
      hasMcpToken: true,
      mcpEndpoint: "",
      autoProvisionMcp: true,
    });
    expect(NodeFS.existsSync(NodePath.join(baseDir, HubExtensions.HUB_SSH_BROKER_FILE_NAME))).toBe(
      false,
    );

    const health = await request(port, "GET", "/proxy/hub/ssh/health", { headers: sessionHeaders });
    expect(health.statusCode).toBe(200);
    const healthBody = JSON.parse(health.body) as Record<string, unknown>;
    expect(healthBody["ok"]).toBe(true);
    expect(healthBody["hostCount"]).toBe(0);
    expect(typeof healthBody["version"]).toBe("string");
    expect(NodeFS.existsSync(NodePath.join(baseDir, "ssh-broker", "tokens.json"))).toBe(true);
  });

  it("upgrades an empty legacy broker file to the built-in default", async () => {
    const baseDir = makeBaseDir();
    writeSshBrokerConfig(baseDir, {
      enabled: false,
      brokerUrl: "",
      adminToken: "",
      mcpEndpoint: "",
    });
    const port = await serveHub(baseDir);

    const config = await request(port, "GET", "/proxy/hub/ssh/config", { headers: sessionHeaders });
    expect(config.statusCode).toBe(200);
    expect(JSON.parse(config.body)).toEqual({
      mode: "builtin",
      enabled: true,
      brokerUrl: "",
      hasAdminToken: false,
      hasMcpToken: true,
      mcpEndpoint: "",
      autoProvisionMcp: true,
    });

    const health = await request(port, "GET", "/proxy/hub/ssh/health", { headers: sessionHeaders });
    expect((JSON.parse(health.body) as { ok: boolean }).ok).toBe(true);
  });

  it("keeps a legacy external broker external", async () => {
    const baseDir = makeBaseDir();
    writeSshBrokerConfig(baseDir, {
      enabled: true,
      brokerUrl: "http://127.0.0.1:3790",
      adminToken: "admin-secret",
      mcpEndpoint: "http://127.0.0.1:3790/mcp",
    });
    const port = await serveHub(baseDir);

    const config = await request(port, "GET", "/proxy/hub/ssh/config", { headers: sessionHeaders });
    const body = JSON.parse(config.body) as {
      mode: string;
      enabled: boolean;
      autoProvisionMcp: boolean;
    };
    expect(body.mode).toBe("external");
    expect(body.enabled).toBe(true);
    expect(body.autoProvisionMcp).toBe(true);
  });

  it("reports a disabled broker as empty instead of an error", async () => {
    const baseDir = makeBaseDir();
    writeSshBrokerConfig(baseDir, {
      mode: "builtin",
      enabled: false,
      brokerUrl: "",
      adminToken: "",
      mcpEndpoint: "",
      autoProvisionMcp: true,
    });
    const port = await serveHub(baseDir);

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

  it("tests a draft host through the built-in broker without storing it", async () => {
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);
    const previousBinary = process.env["T3_SSH_BIN"];
    process.env["T3_SSH_BIN"] = writeFakeSsh("echo 'ok'; echo 'draft-host'\n");
    try {
      expect((await request(port, "POST", "/proxy/hub/ssh/hosts/test")).statusCode).toBe(401);

      const notAllowed = await request(port, "GET", "/proxy/hub/ssh/hosts/test", {
        headers: sessionHeaders,
      });
      expect(notAllowed.statusCode).toBe(405);

      const tested = await request(port, "POST", "/proxy/hub/ssh/hosts/test", {
        headers: { ...sessionHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          id: "draft",
          label: "Draft",
          host: "10.0.0.7",
          username: "deploy",
          password: "draft-password",
        }),
      });
      expect(tested.statusCode).toBe(200);
      const payload = JSON.parse(tested.body) as Record<string, unknown>;
      expect(payload["ok"]).toBe(true);
      expect(payload["banner"]).toBe("draft-host");

      const hosts = await request(port, "GET", "/proxy/hub/ssh/hosts", { headers: sessionHeaders });
      expect(JSON.parse(hosts.body)).toEqual({ hosts: [] });
      expect(NodeFS.existsSync(NodePath.join(baseDir, "ssh-broker", "hosts.enc"))).toBe(false);
    } finally {
      if (previousBinary === undefined) delete process.env["T3_SSH_BIN"];
      else process.env["T3_SSH_BIN"] = previousBinary;
    }

    const disabledDir = makeBaseDir();
    writeSshBrokerConfig(disabledDir, {
      mode: "builtin",
      enabled: false,
      brokerUrl: "",
      adminToken: "",
      mcpEndpoint: "",
      autoProvisionMcp: true,
    });
    const disabledPort = await serveHub(disabledDir);
    const disabled = await request(disabledPort, "POST", "/proxy/hub/ssh/hosts/test", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ id: "draft", host: "10.0.0.7", username: "deploy" }),
    });
    expect(disabled.statusCode).toBe(503);
  });

  it("forwards a draft host test to an external broker with its own token", async () => {
    const broker = await serveBroker();
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);
    await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "external",
        enabled: true,
        brokerUrl: broker.origin,
        adminToken: "broker-token",
      }),
    });

    const body = { id: "draft", host: "10.0.0.7", username: "deploy", password: "draft-password" };
    const tested = await request(port, "POST", "/proxy/hub/ssh/hosts/test", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(tested.statusCode).toBe(201);
    expect(JSON.parse(tested.body)).toEqual({ path: "/admin/hosts/test" });
    expect(broker.requests).toHaveLength(1);
    const received = broker.requests[0];
    expect(received?.method).toBe("POST");
    expect(received?.url).toBe("/admin/hosts/test");
    expect(received?.headers.authorization).toBe("Bearer broker-token");
    expect(received?.headers.cookie).toBeUndefined();
    expect(received?.body).toBe(JSON.stringify(body));
  });

  it("redacts draft credentials from a failed connection test and its audit", async () => {
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);
    const previousBinary = process.env["T3_SSH_BIN"];
    process.env["T3_SSH_BIN"] = writeFakeSsh('sh "$SSH_ASKPASS" "password:" >&2\nexit 1\n');
    try {
      const tested = await request(port, "POST", "/proxy/hub/ssh/hosts/test", {
        headers: { ...sessionHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          id: "draft",
          host: "10.0.0.7",
          username: "deploy",
          password: "draft-secret",
        }),
      });
      expect(tested.statusCode).toBe(200);
      const payload = JSON.parse(tested.body) as Record<string, unknown>;
      expect(payload["ok"]).toBe(false);
      expect(tested.body).not.toContain("draft-secret");

      const audit = await request(port, "GET", "/proxy/hub/ssh/audit", {
        headers: sessionHeaders,
      });
      expect(audit.body).not.toContain("draft-secret");
    } finally {
      if (previousBinary === undefined) delete process.env["T3_SSH_BIN"];
      else process.env["T3_SSH_BIN"] = previousBinary;
    }
  });

  it('allows a host whose id is "test" to be updated and deleted', async () => {
    const port = await serveHub(makeBaseDir());

    const created = await request(port, "POST", "/proxy/hub/ssh/hosts", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        id: "test",
        host: "10.0.0.5",
        username: "deploy",
        password: "test-secret",
      }),
    });
    expect(created.statusCode).toBe(201);

    const updated = await request(port, "PUT", "/proxy/hub/ssh/hosts/test", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ label: "Renamed", host: "10.0.0.6", username: "deploy" }),
    });
    expect(updated.statusCode).toBe(200);
    expect((JSON.parse(updated.body) as { host: { label: string } }).host.label).toBe("Renamed");

    const removed = await request(port, "DELETE", "/proxy/hub/ssh/hosts/test", {
      headers: sessionHeaders,
    });
    expect(removed.statusCode).toBe(200);
  });

  it("forwards admin calls with the broker token and without the browser's cookie", async () => {
    const broker = await serveBroker();
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);
    await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "external",
        enabled: true,
        brokerUrl: broker.origin,
        adminToken: "broker-token",
      }),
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

  it("fills in the default ssh broker address when it is only enabled", async () => {
    expect(HubExtensions.DEFAULT_SSH_BROKER_URL).toBe("http://127.0.0.1:3790");
    expect(HubExtensions.DEFAULT_SSH_MCP_ENDPOINT).toBe("http://127.0.0.1:3790/mcp");

    const defaultsPort = await serveHub(makeBaseDir());
    const enabled = await request(defaultsPort, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ mode: "external", enabled: true, adminToken: "admin-secret" }),
    });
    expect(enabled.statusCode).toBe(200);
    expect(JSON.parse(enabled.body)).toEqual({
      mode: "external",
      enabled: true,
      hasMcpToken: false,
      brokerUrl: HubExtensions.DEFAULT_SSH_BROKER_URL,
      hasAdminToken: true,
      mcpEndpoint: HubExtensions.DEFAULT_SSH_MCP_ENDPOINT,
      autoProvisionMcp: true,
    });

    const derivedPort = await serveHub(makeBaseDir());
    const derived = await request(derivedPort, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "external",
        enabled: true,
        brokerUrl: "http://10.0.0.9:4000/",
        adminToken: "admin-secret",
      }),
    });
    expect(derived.statusCode).toBe(200);
    expect(JSON.parse(derived.body)).toEqual({
      mode: "external",
      enabled: true,
      hasMcpToken: false,
      brokerUrl: "http://10.0.0.9:4000",
      hasAdminToken: true,
      mcpEndpoint: "http://10.0.0.9:4000/mcp",
      autoProvisionMcp: true,
    });

    const customPort = await serveHub(makeBaseDir());
    const custom = await request(customPort, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "external",
        enabled: true,
        brokerUrl: "http://127.0.0.1:5000",
        adminToken: "admin-secret",
        mcpEndpoint: "http://127.0.0.1:6000/mcp",
      }),
    });
    expect(custom.statusCode).toBe(200);
    expect(JSON.parse(custom.body)).toEqual({
      mode: "external",
      enabled: true,
      hasMcpToken: false,
      brokerUrl: "http://127.0.0.1:5000",
      hasAdminToken: true,
      mcpEndpoint: "http://127.0.0.1:6000/mcp",
      autoProvisionMcp: true,
    });

    const moved = await request(customPort, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ mode: "external", enabled: true, brokerUrl: "http://127.0.0.1:5001" }),
    });
    expect(moved.statusCode).toBe(200);
    expect(JSON.parse(moved.body)).toEqual({
      mode: "external",
      enabled: true,
      hasMcpToken: false,
      brokerUrl: "http://127.0.0.1:5001",
      hasAdminToken: true,
      mcpEndpoint: "http://127.0.0.1:6000/mcp",
      autoProvisionMcp: true,
    });
  });

  it("answers 503 until the runtime knows where the hub stores its state", async () => {
    const port = await serveHub(undefined);

    const response = await request(port, "GET", "/proxy/hub/profile", { headers: sessionHeaders });
    expect(response.statusCode).toBe(503);
  });

  describe("ssh broker auto-detect", () => {
    let previousDisableScan: string | undefined;
    let previousStateDir: string | undefined;

    beforeAll(() => {
      previousDisableScan = process.env["T3_SSH_BROKER_DISABLE_DEFAULT_TOKEN_SCAN"];
      previousStateDir = process.env["T3_SSH_BROKER_STATE_DIR"];
      process.env["T3_SSH_BROKER_DISABLE_DEFAULT_TOKEN_SCAN"] = "1";
      delete process.env["T3_SSH_BROKER_STATE_DIR"];
    });

    afterAll(() => {
      if (previousDisableScan === undefined) {
        delete process.env["T3_SSH_BROKER_DISABLE_DEFAULT_TOKEN_SCAN"];
      } else {
        process.env["T3_SSH_BROKER_DISABLE_DEFAULT_TOKEN_SCAN"] = previousDisableScan;
      }
      if (previousStateDir === undefined) delete process.env["T3_SSH_BROKER_STATE_DIR"];
      else process.env["T3_SSH_BROKER_STATE_DIR"] = previousStateDir;
    });

    const detect = (port: number, body?: unknown) =>
      request(port, "POST", "/proxy/hub/ssh/detect", {
        headers: { ...sessionHeaders, "content-type": "application/json" },
        body: body === undefined ? "" : JSON.stringify(body),
      });

    it("refuses a broker that is not on loopback", async () => {
      const port = await serveHub(makeBaseDir());

      const response = await detect(port, { brokerUrl: "http://10.0.0.5:3790" });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body)).toEqual({
        ok: false,
        detected: false,
        error: "Auto-detect only works for a local loopback broker URL.",
      });
    });

    it("adopts the local broker token without returning any secret", async () => {
      const baseDir = makeBaseDir();
      writeBrokerTokens(baseDir, DETECT_ADMIN_TOKEN, DETECT_MCP_TOKEN);
      const broker = await serveHealthBroker({ adminToken: DETECT_ADMIN_TOKEN });
      const port = await serveHub(baseDir);

      const response = await detect(port, { brokerUrl: broker.origin });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        ok: true,
        detected: true,
        config: {
          mode: "external",
          enabled: true,
          brokerUrl: broker.origin,
          hasAdminToken: true,
          hasMcpToken: true,
          mcpEndpoint: `${broker.origin}/mcp`,
          autoProvisionMcp: true,
        },
        health: { ok: true, configured: true, hostCount: 2, version: "1", error: null },
      });
      expect(response.body.includes(DETECT_ADMIN_TOKEN)).toBe(false);
      expect(response.body.includes(DETECT_MCP_TOKEN)).toBe(false);
      expect(broker.requests).toHaveLength(2);
      expect(broker.requests[0]?.headers.authorization).toBeUndefined();
      expect(broker.requests[1]?.headers.authorization).toBe(`Bearer ${DETECT_ADMIN_TOKEN}`);

      const file = NodePath.join(baseDir, HubExtensions.HUB_SSH_BROKER_FILE_NAME);
      expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(NodeFS.readFileSync(file, "utf8"))).toEqual({
        mode: "external",
        enabled: true,
        brokerUrl: broker.origin,
        adminToken: DETECT_ADMIN_TOKEN,
        mcpEndpoint: `${broker.origin}/mcp`,
        autoProvisionMcp: true,
      });
    });

    it("reports a running broker whose token file the hub cannot read", async () => {
      const broker = await serveHealthBroker({ adminToken: DETECT_ADMIN_TOKEN });
      const port = await serveHub(makeBaseDir());

      const response = await detect(port, { brokerUrl: broker.origin });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        ok: false,
        detected: false,
        reason: "token-not-readable",
        error: "t3-ssh-broker is running, but its token file is not readable by the Hub.",
      });
    });

    it("does not send a token to a service that is not the broker", async () => {
      const baseDir = makeBaseDir();
      writeBrokerTokens(baseDir, DETECT_ADMIN_TOKEN, DETECT_MCP_TOKEN);
      const broker = await serveBroker();
      const port = await serveHub(baseDir);

      const response = await detect(port, { brokerUrl: broker.origin });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({
        ok: false,
        detected: false,
        reason: "not-a-broker",
      });
      expect(broker.requests).toHaveLength(1);
      expect(broker.requests[0]?.headers.authorization).toBeUndefined();
    });

    it("reports a token file with no broker listening", async () => {
      const baseDir = makeBaseDir();
      writeBrokerTokens(baseDir, DETECT_ADMIN_TOKEN, DETECT_MCP_TOKEN);
      const port = await serveHub(baseDir);
      const deadPort = await closedPort();
      const brokerUrl = `http://127.0.0.1:${deadPort}`;

      const response = await detect(port, { brokerUrl });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        ok: false,
        detected: false,
        reason: "broker-unreachable",
        error: `Found a local broker token, but t3-ssh-broker did not answer at ${brokerUrl}.`,
      });
    });

    it("reports nothing listening when no token file exists", async () => {
      const port = await serveHub(makeBaseDir());
      const deadPort = await closedPort();
      const brokerUrl = `http://127.0.0.1:${deadPort}`;

      const response = await detect(port, { brokerUrl });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        ok: false,
        detected: false,
        reason: "not-found",
        error: `No local t3-ssh-broker is listening at ${brokerUrl}.`,
      });
    });
  });
});

/** `/proxy/hub/ssh/mcp` is the one hub path a caller reaches with the broker token, not a cookie. */
describe("hub ssh mcp passthrough", () => {
  const adminToken = "hub-admin-token";
  const mcpAuthorization = "Bearer mcp-secret";

  async function configureBroker(port: number, brokerUrl: string, enabled = true) {
    const response = await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ mode: "external", enabled, brokerUrl, adminToken }),
    });
    expect(response.statusCode).toBe(200);
  }

  it("forwards the caller bearer token to /mcp without a hub cookie", async () => {
    const broker = await serveBroker();
    const port = await serveHub(makeBaseDir());
    await configureBroker(port, broker.origin);

    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const response = await request(port, "POST", "/proxy/hub/ssh/mcp", {
      headers: { authorization: mcpAuthorization, "content-type": "application/json" },
      body: payload,
    });

    expect(response.statusCode).toBe(201);
    expect(broker.requests).toHaveLength(1);
    const forwarded = broker.requests[0];
    expect(`${forwarded?.method} ${forwarded?.url}`).toBe("POST /mcp");
    expect(forwarded?.headers.authorization).toBe(mcpAuthorization);
    expect(forwarded?.headers.authorization).not.toBe(`Bearer ${adminToken}`);
    expect(forwarded?.headers.cookie).toBeUndefined();
    expect(forwarded?.body).toBe(payload);
  });

  it("refuses a missing or malformed bearer token before reaching the broker", async () => {
    const broker = await serveBroker();
    const port = await serveHub(makeBaseDir());
    await configureBroker(port, broker.origin);

    const missing = await request(port, "POST", "/proxy/hub/ssh/mcp", { body: "{}" });
    expect(missing.statusCode).toBe(401);
    expect(JSON.parse(missing.body)).toEqual({ error: "Missing bearer token." });

    const otherScheme = await request(port, "POST", "/proxy/hub/ssh/mcp", {
      headers: { authorization: "Basic hub-admin-token" },
      body: "{}",
    });
    expect(otherScheme.statusCode).toBe(401);

    const tokenless = await request(port, "POST", "/proxy/hub/ssh/mcp", {
      headers: { authorization: "Bearer" },
      body: "{}",
    });
    expect(tokenless.statusCode).toBe(401);
    expect(broker.requests).toHaveLength(0);
  });

  it("allows only POST on the mcp passthrough", async () => {
    const port = await serveHub(makeBaseDir());

    const response = await request(port, "GET", "/proxy/hub/ssh/mcp", {
      headers: { authorization: mcpAuthorization },
    });
    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("POST");
  });

  it("answers 503 while the broker is disabled or unconfigured", async () => {
    const broker = await serveBroker();
    const disabledPort = await serveHub(makeBaseDir());
    await configureBroker(disabledPort, broker.origin, false);

    const disabled = await request(disabledPort, "POST", "/proxy/hub/ssh/mcp", {
      headers: { authorization: mcpAuthorization },
      body: "{}",
    });
    expect(disabled.statusCode).toBe(503);
    expect(JSON.parse(disabled.body)).toEqual({
      error: "SSH broker is not configured or disabled.",
    });

    const unconfiguredBaseDir = makeBaseDir();
    writeSshBrokerConfig(unconfiguredBaseDir, {
      mode: "builtin",
      enabled: false,
      brokerUrl: "",
      adminToken: "",
      mcpEndpoint: "",
      autoProvisionMcp: true,
    });
    const unconfiguredPort = await serveHub(unconfiguredBaseDir);
    const unconfigured = await request(unconfiguredPort, "POST", "/proxy/hub/ssh/mcp", {
      headers: { authorization: mcpAuthorization },
      body: "{}",
    });
    expect(unconfigured.statusCode).toBe(503);
    expect(broker.requests).toHaveLength(0);
  });

  it("provisions the local external broker token that matches the saved admin token", async () => {
    const baseDir = makeBaseDir();
    writeBrokerTokens(baseDir, DETECT_ADMIN_TOKEN, DETECT_MCP_TOKEN);
    writeSshBrokerConfig(baseDir, {
      mode: "external",
      enabled: true,
      brokerUrl: "http://127.0.0.1:3790",
      adminToken: DETECT_ADMIN_TOKEN,
      mcpEndpoint: "http://127.0.0.1:3790/mcp",
      autoProvisionMcp: true,
    });
    const port = await serveHub(baseDir);

    const response = await request(port, "GET", "/proxy/hub/ssh/mcp-provision", {
      headers: sessionHeaders,
    });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as Record<string, unknown>;
    expect(body["available"]).toBe(true);
    expect(body["mode"]).toBe("external");
    expect(body["serverName"]).toBe("t3-ssh");
    expect(body["mcpToken"]).toBe(DETECT_MCP_TOKEN);
    expect(body["tokenFingerprint"]).toBe(
      NodeCrypto.createHash("sha256").update(DETECT_MCP_TOKEN).digest("hex").slice(0, 12),
    );
    expect(response.body.includes(DETECT_ADMIN_TOKEN)).toBe(false);

    const config = await request(port, "GET", "/proxy/hub/ssh/config", { headers: sessionHeaders });
    expect((JSON.parse(config.body) as { hasMcpToken: boolean }).hasMcpToken).toBe(true);
  });

  it("withholds the token when the local broker uses another admin token", async () => {
    const baseDir = makeBaseDir();
    writeBrokerTokens(baseDir, DETECT_ADMIN_TOKEN, DETECT_MCP_TOKEN);
    writeSshBrokerConfig(baseDir, {
      mode: "external",
      enabled: true,
      brokerUrl: "http://127.0.0.1:3790",
      adminToken: "f".repeat(64),
      mcpEndpoint: "http://127.0.0.1:3790/mcp",
      autoProvisionMcp: true,
    });
    const port = await serveHub(baseDir);

    const response = await request(port, "GET", "/proxy/hub/ssh/mcp-provision", {
      headers: sessionHeaders,
    });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as Record<string, unknown>;
    expect(body["available"]).toBe(false);
    expect(body["reason"]).toBe("mcp-token-unavailable");
    expect(response.body.includes(DETECT_MCP_TOKEN)).toBe(false);
  });

  it("keeps every other hub path behind the hub cookie", async () => {
    const broker = await serveBroker();
    const port = await serveHub(makeBaseDir());
    await configureBroker(port, broker.origin);

    for (const path of [
      "/proxy/hub/ssh/mcp/../hosts",
      "/proxy/hub/ssh/mcp/",
      "/proxy/hub/ssh/mcpx",
      "/proxy/hub/ssh/hosts",
    ]) {
      const response = await request(port, "POST", path, {
        headers: { authorization: mcpAuthorization },
        body: "{}",
      });
      expect({ path, statusCode: response.statusCode }).toEqual({ path, statusCode: 401 });
    }
    expect(broker.requests).toHaveLength(0);
  });
});

/** The Hub answers MCP itself when the broker runs in this process; no port 3790 is involved. */
describe("hub ssh built-in broker", () => {
  const createHost = (port: number) =>
    request(port, "POST", "/proxy/hub/ssh/hosts", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        id: "box",
        host: "10.0.0.5",
        username: "deploy",
        password: "{{SECRET_bbxnyr7e}}",
      }),
    });

  const mcp = (port: number, token: string, payload: unknown) =>
    request(port, "POST", "/proxy/hub/ssh/mcp", {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

  const provision = (port: number) =>
    request(port, "GET", "/proxy/hub/ssh/mcp-provision", { headers: sessionHeaders });

  interface Provisioned {
    readonly available: boolean;
    readonly mode: string;
    readonly autoProvisionMcp: boolean;
    readonly serverName: string;
    readonly mcpEndpoint: string;
    readonly mcpToken: string;
    readonly tokenFingerprint: string;
  }

  it("offers no MCP server, and writes no broker state, until a host exists", async () => {
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);

    const absent = await provision(port);
    expect(absent.statusCode).toBe(200);
    expect(JSON.parse(absent.body)).toEqual({
      available: false,
      reason: "no-hosts",
      mode: "builtin",
      autoProvisionMcp: true,
      serverName: "t3-ssh",
      mcpEndpoint: "",
      mcpToken: null,
      tokenFingerprint: null,
    });
    expect(NodeFS.existsSync(NodePath.join(baseDir, "ssh-broker"))).toBe(false);

    expect((await createHost(port)).statusCode).toBe(201);

    const provisioned = JSON.parse((await provision(port)).body) as Provisioned;
    expect(provisioned.available).toBe(true);
    expect(provisioned.mcpToken).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("disposes the built-in broker without disturbing its stored state", async () => {
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);
    expect((await createHost(port)).statusCode).toBe(201);
    const before = JSON.parse((await provision(port)).body) as Provisioned;

    HubExtensions.disposeBuiltinSshBroker(baseDir);
    HubExtensions.disposeBuiltinSshBroker(baseDir);

    const after = JSON.parse((await provision(port)).body) as Provisioned;
    expect(after.available).toBe(true);
    expect(after.mcpToken).toBe(before.mcpToken);
    const tools = await mcp(port, after.mcpToken, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(tools.statusCode).toBe(200);
  });

  it("serves hosts, provisioning, and MCP calls from the process itself", async () => {
    const baseDir = makeBaseDir();
    const port = await serveHub(baseDir);

    const created = await createHost(port);
    expect(created.statusCode).toBe(201);
    expect((JSON.parse(created.body) as { host: { id: string } }).host.id).toBe("box");

    const hosts = await request(port, "GET", "/proxy/hub/ssh/hosts", { headers: sessionHeaders });
    expect(hosts.statusCode).toBe(200);
    const hostList = JSON.parse(hosts.body) as { hosts: Array<{ id: string }> };
    expect(hostList.hosts.map((host) => host.id)).toEqual(["box"]);

    expect((await request(port, "GET", "/proxy/hub/ssh/mcp-provision")).statusCode).toBe(401);

    const provisioned = await provision(port);
    expect(provisioned.statusCode).toBe(200);
    expect(provisioned.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(provisioned.body) as Provisioned;
    expect(body.available).toBe(true);
    expect(body.mode).toBe("builtin");
    expect(body.autoProvisionMcp).toBe(true);
    expect(body.serverName).toBe("t3-ssh");
    expect(body.mcpEndpoint).toBe("");
    expect(body.mcpToken).toMatch(/^[0-9a-f]{64}$/u);
    expect(body.tokenFingerprint).toBe(
      NodeCrypto.createHash("sha256").update(body.mcpToken).digest("hex").slice(0, 12),
    );
    expect(provisioned.body.includes("adminToken")).toBe(false);
    expect(provisioned.body.includes("admin_token")).toBe(false);

    const initialize = await mcp(port, body.mcpToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
    });
    expect(initialize.statusCode).toBe(200);
    const initialized = JSON.parse(initialize.body) as {
      result: { serverInfo: { name: string } };
    };
    expect(initialized.result.serverInfo.name).toBe("t3-ssh-broker");

    const tools = await mcp(port, body.mcpToken, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(tools.statusCode).toBe(200);
    const toolList = JSON.parse(tools.body) as { result: { tools: Array<{ name: string }> } };
    expect(toolList.result.tools.map((tool) => tool.name)).toContain("ssh_list_hosts");

    const called = await mcp(port, body.mcpToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "ssh_list_hosts", arguments: {} },
    });
    expect(called.statusCode).toBe(200);
    const toolCall = JSON.parse(called.body) as {
      result: { content: Array<{ text: string }> };
    };
    expect(toolCall.result.content[0]?.text).toContain("box");
    const target = JSON.parse(hosts.body).hosts[0].targetRef;
    expect(target).toMatch(/^[a-f0-9]{32}$/u);
    expect(JSON.parse(toolCall.result.content[0]!.text)[0].targetRef).toBe(target);
    for (const name of ["ssh_exec", "ssh_read_file", "ssh_write_file"]) {
      const mismatch = await mcp(port, body.mcpToken, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name, arguments: { host: "box", targetRef: "another-broker" } },
      });
      expect(JSON.parse(mismatch.body).result.isError).toBe(true);
      expect(mismatch.body).toContain("SSH target mismatch");
    }

    const wrong = await mcp(port, "0".repeat(64), { jsonrpc: "2.0", id: 4, method: "tools/list" });
    expect(wrong.statusCode).toBe(401);
  });

  it("rotates the MCP token and rejects the old one immediately", async () => {
    const port = await serveHub(makeBaseDir());
    expect((await createHost(port)).statusCode).toBe(201);
    const before = JSON.parse((await provision(port)).body) as Provisioned;
    expect(before.available).toBe(true);

    const rotated = await request(port, "POST", "/proxy/hub/ssh/rotate-mcp-token", {
      headers: sessionHeaders,
    });
    expect(rotated.statusCode).toBe(200);
    const rotation = JSON.parse(rotated.body) as { ok: boolean; tokenFingerprint: string };
    expect(rotation.ok).toBe(true);
    expect(rotated.body.includes(before.mcpToken)).toBe(false);

    const oldToken = await mcp(port, before.mcpToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(oldToken.statusCode).toBe(401);

    const after = JSON.parse((await provision(port)).body) as Provisioned;
    expect(after.mcpToken).not.toBe(before.mcpToken);
    expect(after.tokenFingerprint).toBe(rotation.tokenFingerprint);

    const newToken = await mcp(port, after.mcpToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(newToken.statusCode).toBe(200);
  });

  it("answers 503 once the built-in broker is disabled", async () => {
    const port = await serveHub(makeBaseDir());
    expect((await createHost(port)).statusCode).toBe(201);
    const token = (JSON.parse((await provision(port)).body) as Provisioned).mcpToken;

    const saved = await request(port, "PUT", "/proxy/hub/ssh/config", {
      headers: { ...sessionHeaders, "content-type": "application/json" },
      body: JSON.stringify({ mode: "builtin", enabled: false }),
    });
    expect(saved.statusCode).toBe(200);
    expect((JSON.parse(saved.body) as { enabled: boolean }).enabled).toBe(false);

    const call = await mcp(port, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(call.statusCode).toBe(503);

    const provisioned = JSON.parse((await provision(port)).body) as {
      available: boolean;
      reason: string;
      mode: string;
    };
    expect(provisioned.available).toBe(false);
    expect(provisioned.reason).toBe("disabled");
    expect(provisioned.mode).toBe("builtin");

    const rotate = await request(port, "POST", "/proxy/hub/ssh/rotate-mcp-token", {
      headers: sessionHeaders,
    });
    expect(rotate.statusCode).toBe(503);

    const hosts = await request(port, "GET", "/proxy/hub/ssh/hosts", { headers: sessionHeaders });
    expect(JSON.parse(hosts.body)).toEqual({ enabled: false, hosts: [] });

    const health = await request(port, "GET", "/proxy/hub/ssh/health", { headers: sessionHeaders });
    expect(JSON.parse(health.body)).toEqual({ ok: false, configured: false });

    const create = await createHost(port);
    expect(create.statusCode).toBe(503);
  });

  it("refuses to rotate an external broker and keeps each method on its route", async () => {
    const baseDir = makeBaseDir();
    writeSshBrokerConfig(baseDir, {
      mode: "external",
      enabled: true,
      brokerUrl: "http://127.0.0.1:3790",
      adminToken: "admin-secret",
      mcpEndpoint: "http://127.0.0.1:3790/mcp",
      autoProvisionMcp: true,
    });
    const port = await serveHub(baseDir);

    const rotate = await request(port, "POST", "/proxy/hub/ssh/rotate-mcp-token", {
      headers: sessionHeaders,
    });
    expect(rotate.statusCode).toBe(400);
    expect(JSON.parse(rotate.body)).toEqual({
      error: "Rotating the MCP token is only supported in built-in broker mode.",
    });

    const unavailable = await provision(port);
    expect(unavailable.statusCode).toBe(200);
    const body = JSON.parse(unavailable.body) as { available: boolean; reason: string };
    expect(body.available).toBe(false);
    expect(body.reason).toBe("mcp-token-unavailable");

    const provisioningPost = await request(port, "POST", "/proxy/hub/ssh/mcp-provision", {
      headers: sessionHeaders,
    });
    expect(provisioningPost.statusCode).toBe(405);
    expect(provisioningPost.headers.allow).toBe("GET");

    const rotateGet = await request(port, "GET", "/proxy/hub/ssh/rotate-mcp-token", {
      headers: sessionHeaders,
    });
    expect(rotateGet.statusCode).toBe(405);
    expect(rotateGet.headers.allow).toBe("POST");
  });
});
