// oxlint-disable effecttsgo/node-builtin-import -- The broker exposes a small node:http server with no framework.
// oxlint-disable effecttsgo/global-date -- Audit timestamps and policy latency use ISO wall-clock strings.
import * as NodeHttp from "node:http";

import { constantTimeEqual } from "./crypto.ts";
import { SshExecutor, shellSingleQuote } from "./executor.ts";
import { evaluateCommandPolicy, evaluateWritePolicy, redactOutput } from "./policy.ts";
import { sanitizeAdminHost, SshBrokerStore } from "./store.ts";
import { BROKER_VERSION } from "./types.ts";
import type { SshHostInput } from "./types.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_AUDIT_LIMIT = 50;
const MAX_AUDIT_LIMIT = 500;

export interface BrokerServerOptions {
  readonly store: SshBrokerStore;
  readonly executor?: SshExecutor;
  readonly version?: string;
}

export interface BrokerServer {
  readonly server: NodeHttp.Server;
  readonly executor: SshExecutor;
}

export function createBrokerServer(options: BrokerServerOptions): BrokerServer {
  const version = options.version ?? BROKER_VERSION;
  const executor =
    options.executor ??
    new SshExecutor({
      stateDir: options.store.stateDir,
      redactSecrets: () => options.store.getAllSecrets(),
    });
  const server = NodeHttp.createServer((request, response) => {
    handleRequest(options.store, executor, version, request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        sendJson(response, 500, {
          error: error instanceof Error ? error.message : "Internal error",
        });
        return;
      }
      response.destroy();
    });
  });
  return { server, executor };
}

async function handleRequest(
  store: SshBrokerStore,
  executor: SshExecutor,
  version: string,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://broker.invalid");
  if (url.pathname === "/mcp") {
    await handleBrokerMcpRequest(store, executor, request, response);
    return;
  }
  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
    await handleAdmin(store, executor, version, request, response, url);
    return;
  }
  sendJson(response, 404, { error: "Not found" });
}

export async function handleBrokerMcpRequest(
  store: SshBrokerStore,
  executor: SshExecutor,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
): Promise<void> {
  const token = readBearerToken(request);
  if (token === undefined) {
    sendJson(response, 401, { error: "Missing bearer token" });
    return;
  }
  if (!constantTimeEqual(token, store.getTokens().mcpToken)) {
    sendJson(response, 401, { error: "Invalid MCP token" });
    return;
  }
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    sendJson(response, 405, { error: "MCP endpoint only accepts POST" });
    return;
  }
  const body = await readJsonBody(request, response, true);
  if (body === undefined) return;
  if (!isRecord(body)) {
    sendJson(response, 400, jsonRpcError(null, -32700, "Parse error"));
    return;
  }
  const id = body.id ?? null;
  const method = typeof body.method === "string" ? body.method : "";
  const isNotification = body.id === undefined || body.id === null;
  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    response.statusCode = 202;
    response.end();
    return;
  }
  if (method === "initialize") {
    sendJson(response, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "t3-ssh-broker", version: BROKER_VERSION },
      },
    });
    return;
  }
  if (method === "ping") {
    sendJson(response, 200, { jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    sendJson(response, 200, { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } });
    return;
  }
  if (method === "tools/call") {
    const result = await handleToolCall(store, executor, body.params);
    sendJson(response, 200, { jsonrpc: "2.0", id, ...result });
    return;
  }
  if (isNotification) {
    response.statusCode = 202;
    response.end();
    return;
  }
  sendJson(response, 200, jsonRpcError(id, -32601, `Unknown method "${method}"`));
}

const targetRef = {
  type: "string",
  description: "Pass the targetRef from an SSH reference to reject a different broker or target.",
} as const;

const TOOL_DEFINITIONS = [
  {
    name: "ssh_list_hosts",
    description: "List the SSH hosts this broker exposes, with each host permission mode.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ssh_exec",
    description: "Run a command on a configured SSH host after applying its permission policy.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Host alias from ssh_list_hosts." },
        targetRef,
        command: { type: "string", description: "Remote shell command to run." },
        cwd: { type: "string", description: "Optional remote working directory." },
        timeoutSeconds: {
          type: "number",
          minimum: 1,
          maximum: 300,
          description: "Optional timeout, defaults to 60 seconds.",
        },
      },
      required: ["host", "command"],
      additionalProperties: false,
    },
  },
  {
    name: "ssh_read_file",
    description:
      "Read a remote file from a configured SSH host after applying its permission policy.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Host alias from ssh_list_hosts." },
        targetRef,
        path: { type: "string", description: "Absolute or home relative remote path." },
        maxBytes: { type: "number", minimum: 1, maximum: 1048576 },
      },
      required: ["host", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "ssh_write_file",
    description: "Write a remote file through stdin after applying the host write policy.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Host alias from ssh_list_hosts." },
        targetRef,
        path: { type: "string", description: "Absolute or home relative remote path." },
        content: { type: "string", description: "File content, streamed over stdin." },
        mode: { type: "string", description: "Optional octal mode such as 0640." },
      },
      required: ["host", "path", "content"],
      additionalProperties: false,
    },
  },
] as const;

interface ToolCallResult {
  readonly result?: {
    readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
    readonly isError?: boolean;
  };
  readonly error?: { readonly code: number; readonly message: string };
}

async function handleToolCall(
  store: SshBrokerStore,
  executor: SshExecutor,
  params: unknown,
): Promise<ToolCallResult> {
  if (!isRecord(params) || typeof params.name !== "string") {
    return { error: { code: -32602, message: "tools/call requires a tool name" } };
  }
  const name = params.name;
  const args = isRecord(params.arguments) ? params.arguments : {};
  if (name === "ssh_list_hosts") {
    const hosts = store.listMcpHosts();
    store.appendAudit({
      timestamp: new Date().toISOString(),
      action: "ssh_list_hosts",
      hostId: null,
      summary: `${hosts.length} host(s)`,
      allowed: true,
      exitCode: null,
      durationMs: 0,
    });
    return { result: { content: [{ type: "text", text: JSON.stringify(hosts, null, 2) }] } };
  }
  if (name !== "ssh_exec" && name !== "ssh_read_file" && name !== "ssh_write_file") {
    return { error: { code: -32602, message: `Unknown tool "${name}"` } };
  }
  const hostId = typeof args.host === "string" ? args.host : "";
  const host = store.getHost(hostId);
  if (host === undefined) {
    const result = toolError(`Unknown host "${hostId}"`);
    audit(
      store,
      name,
      hostId === "" ? null : hostId,
      "unknown host",
      false,
      null,
      0,
      `Unknown host "${hostId}"`,
    );
    return { result };
  }

  if (args.targetRef !== undefined && args.targetRef !== store.targetRef(host)) {
    audit(store, name, hostId, "SSH target mismatch", false, null, 0, "SSH target mismatch");
    return { result: toolError("SSH target mismatch. Ask the user to select the host again.") };
  }

  if (name === "ssh_exec") {
    if (typeof args.command !== "string" || args.command.trim() === "") {
      return { error: { code: -32602, message: "ssh_exec requires a command" } };
    }
    const command = args.command;
    const cwd = typeof args.cwd === "string" && args.cwd !== "" ? args.cwd : host.defaultCwd;
    const decision = evaluateCommandPolicy(host, command, cwd);
    const summary = summarize(command);
    if (!decision.allowed) {
      audit(store, name, host.id, summary, false, null, 0, decision.reason ?? "blocked by policy");
      return { result: toolError(`Blocked by policy: ${decision.reason ?? "not allowed"}`) };
    }
    const timeoutSeconds = typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : 60;
    const startedAt = Date.now();
    try {
      const chain = store.resolveJumpChain(host.id);
      const result = await executor.execCommand(chain, command, {
        timeoutMs: Math.round(clamp(timeoutSeconds, 1, 300) * 1000),
        ...(cwd !== undefined ? { cwd } : {}),
      });
      audit(
        store,
        name,
        host.id,
        summary,
        true,
        result.exitCode,
        Date.now() - startedAt,
        result.stderr === "" ? undefined : "ssh wrote to stderr",
      );
      return {
        result: {
          content: [{ type: "text", text: formatExecResult(result) }],
          ...(result.timedOut ? { isError: true } : {}),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      audit(store, name, host.id, summary, false, null, Date.now() - startedAt, message);
      return { result: toolError(redactOutput(message, store.getAllSecrets())) };
    }
  }

  if (name === "ssh_read_file") {
    if (typeof args.path !== "string" || args.path.trim() === "") {
      return { error: { code: -32602, message: "ssh_read_file requires a path" } };
    }
    const path = args.path;
    const decision = evaluateCommandPolicy(host, `cat ${shellSingleQuote(path)}`, host.defaultCwd);
    if (!decision.allowed) {
      audit(
        store,
        name,
        host.id,
        summarize(path),
        false,
        null,
        0,
        decision.reason ?? "blocked by policy",
      );
      return { result: toolError(`Blocked by policy: ${decision.reason ?? "not allowed"}`) };
    }
    const maxBytes =
      typeof args.maxBytes === "number" && Number.isFinite(args.maxBytes)
        ? Math.min(Math.max(Math.trunc(args.maxBytes), 1), 1024 * 1024)
        : undefined;
    const startedAt = Date.now();
    try {
      const chain = store.resolveJumpChain(host.id);
      const result = await executor.readFile(chain, path, maxBytes);
      audit(
        store,
        name,
        host.id,
        summarize(path),
        true,
        result.exitCode,
        Date.now() - startedAt,
        undefined,
      );
      const body = result.truncated ? `${result.content}\n[truncated]` : result.content;
      const text =
        result.exitCode === 0
          ? body
          : result.stderr.trim() || `ssh exited with code ${String(result.exitCode)}`;
      return {
        result: {
          content: [{ type: "text", text }],
          ...(result.exitCode === 0 ? {} : { isError: true }),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      audit(store, name, host.id, summarize(path), false, null, Date.now() - startedAt, message);
      return { result: toolError(redactOutput(message, store.getAllSecrets())) };
    }
  }

  if (typeof args.path !== "string" || args.path.trim() === "") {
    return { error: { code: -32602, message: "ssh_write_file requires a path" } };
  }
  if (typeof args.content !== "string") {
    return { error: { code: -32602, message: "ssh_write_file requires string content" } };
  }
  const path = args.path;
  const decision = evaluateWritePolicy(host, path);
  if (!decision.allowed) {
    audit(
      store,
      name,
      host.id,
      summarize(path),
      false,
      null,
      0,
      decision.reason ?? "blocked by policy",
    );
    return { result: toolError(`Blocked by policy: ${decision.reason ?? "not allowed"}`) };
  }
  const mode = typeof args.mode === "string" ? args.mode : undefined;
  const startedAt = Date.now();
  try {
    const chain = store.resolveJumpChain(host.id);
    const result = await executor.writeFile(chain, path, args.content, mode);
    audit(
      store,
      name,
      host.id,
      summarize(path),
      true,
      result.exitCode,
      Date.now() - startedAt,
      undefined,
    );
    return {
      result: {
        content: [
          {
            type: "text",
            text:
              result.exitCode === 0
                ? `Wrote ${result.bytesWritten} bytes to ${path}`
                : `ssh exited with code ${String(result.exitCode)}: ${result.stderr}`,
          },
        ],
        ...(result.exitCode === 0 ? {} : { isError: true }),
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    audit(store, name, host.id, summarize(path), false, null, Date.now() - startedAt, message);
    return { result: toolError(redactOutput(message, store.getAllSecrets())) };
  }
}

function audit(
  store: SshBrokerStore,
  action: string,
  hostId: string | null,
  summary: string,
  allowed: boolean,
  exitCode: number | null,
  durationMs: number,
  error: string | undefined,
): void {
  store.appendAudit({
    timestamp: new Date().toISOString(),
    action,
    hostId,
    summary,
    allowed,
    exitCode,
    durationMs,
    ...(error !== undefined ? { error: summarize(error, 300) } : {}),
  });
}

function toolError(text: string): {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly isError: true;
} {
  return { content: [{ type: "text", text }], isError: true };
}

function formatExecResult(result: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timedOut: boolean;
}): string {
  const lines = [
    `exit code: ${String(result.exitCode)}`,
    `duration: ${result.durationMs}ms`,
    ...(result.timedOut ? ["timed out: ssh was killed after the timeout"] : []),
    "--- stdout ---",
    result.stdout,
    "--- stderr ---",
    result.stderr,
  ];
  return lines.join("\n");
}

async function handleAdmin(
  store: SshBrokerStore,
  executor: SshExecutor,
  version: string,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  url: URL,
): Promise<void> {
  const tokens = store.getTokens();
  const token = readBearerToken(request);
  if (token === undefined) {
    sendJson(response, 401, { error: "Missing bearer token" });
    return;
  }
  if (constantTimeEqual(token, tokens.mcpToken) && !constantTimeEqual(token, tokens.adminToken)) {
    sendJson(response, 403, { error: "MCP tokens cannot access admin endpoints" });
    return;
  }
  if (!constantTimeEqual(token, tokens.adminToken)) {
    sendJson(response, 401, { error: "Invalid admin token" });
    return;
  }
  await handleBrokerAdminRequest(store, executor, version, request, response, url);
}

/**
 * Serves the admin routes for a caller that was already authenticated: the standalone HTTP
 * server checks the admin bearer token first, while the Hub calls this after its own session
 * cookie check, so neither path passes through the other.
 */
export async function handleBrokerAdminRequest(
  store: SshBrokerStore,
  executor: SshExecutor,
  version: string,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  adminUrl: URL,
): Promise<void> {
  const segments = adminUrl.pathname.split("/").filter((segment) => segment !== "");
  const method = request.method ?? "GET";
  try {
    if (segments.length === 2 && segments[1] === "health") {
      if (method !== "GET") return methodNotAllowed(response, "GET");
      sendJson(response, 200, {
        ok: true,
        hostCount: store.listAdminHosts().length,
        version,
      });
      return;
    }
    if (segments.length === 2 && segments[1] === "audit") {
      if (method !== "GET") return methodNotAllowed(response, "GET");
      const limit = clamp(
        Number(adminUrl.searchParams.get("limit") ?? DEFAULT_AUDIT_LIMIT),
        1,
        MAX_AUDIT_LIMIT,
      );
      sendJson(response, 200, { entries: store.readAudit(Math.trunc(limit)) });
      return;
    }
    if (segments.length === 2 && segments[1] === "hosts") {
      if (method === "GET") {
        sendJson(response, 200, { hosts: store.listAdminHosts() });
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(request, response);
        if (body === undefined) return;
        if (!isRecord(body))
          return sendJson(response, 400, { error: "Host payload must be an object" });
        const record = store.upsertHost(body as unknown as SshHostInput);
        audit(
          store,
          "admin.host.create",
          record.id,
          `created ${record.id}`,
          true,
          null,
          0,
          undefined,
        );
        sendJson(response, 201, { host: sanitizeAdminHost(record) });
        return;
      }
      return methodNotAllowed(response, "GET, POST");
    }
    if (
      segments.length === 3 &&
      segments[1] === "hosts" &&
      segments[2] === "test" &&
      method === "POST"
    ) {
      const body = await readJsonBody(request, response);
      if (body === undefined) return;
      if (!isRecord(body))
        return sendJson(response, 400, { error: "Host payload must be an object" });
      const startedAt = Date.now();
      const { host, chain } = store.resolveCandidateChain(body as unknown as SshHostInput);
      const draftSecrets = collectSecrets(body);
      const result = await executor.testConnection(chain, { extraSecrets: draftSecrets });
      const error =
        result.error === undefined
          ? undefined
          : redactOutput(result.error, [...store.getAllSecrets(), ...draftSecrets]);
      audit(
        store,
        "admin.host.test-draft",
        host.id,
        `tested draft ${host.id}`,
        result.ok,
        null,
        Date.now() - startedAt,
        result.ok ? undefined : error,
      );
      sendJson(response, 200, error === undefined ? result : { ...result, error });
      return;
    }
    if (segments.length === 3 && segments[1] === "hosts") {
      const id = decodeSegment(segments[2] ?? "");
      if (id === undefined) return sendJson(response, 400, { error: "Invalid host id" });
      if (method === "PUT") {
        if (store.getHost(id) === undefined)
          return sendJson(response, 404, { error: `Host "${id}" does not exist` });
        const body = await readJsonBody(request, response);
        if (body === undefined) return;
        if (!isRecord(body))
          return sendJson(response, 400, { error: "Host payload must be an object" });
        const record = store.upsertHost({ ...body, id } as unknown as SshHostInput);
        audit(
          store,
          "admin.host.update",
          record.id,
          `updated ${record.id}`,
          true,
          null,
          0,
          undefined,
        );
        sendJson(response, 200, { host: sanitizeAdminHost(record) });
        return;
      }
      if (method === "DELETE") {
        const removed = store.deleteHost(id);
        audit(
          store,
          "admin.host.delete",
          removed.id,
          `deleted ${removed.id}`,
          true,
          null,
          0,
          undefined,
        );
        sendJson(response, 200, { deleted: true });
        return;
      }
      return methodNotAllowed(response, "PUT, DELETE");
    }
    if (segments.length === 4 && segments[1] === "hosts" && segments[3] === "test") {
      if (method !== "POST") return methodNotAllowed(response, "POST");
      const id = decodeSegment(segments[2] ?? "");
      if (id === undefined) return sendJson(response, 400, { error: "Invalid host id" });
      const host = store.getHost(id);
      if (host === undefined)
        return sendJson(response, 404, { error: `Host "${id}" does not exist` });
      const startedAt = Date.now();
      const chain = store.resolveJumpChain(id);
      const result = await executor.testConnection(chain);
      audit(
        store,
        "admin.host.test",
        id,
        `tested ${id}`,
        result.ok,
        null,
        Date.now() - startedAt,
        result.ok ? undefined : result.error,
      );
      sendJson(response, 200, result);
      return;
    }
    sendJson(response, 404, { error: "Not found" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = message.includes("does not exist")
      ? 404
      : message.includes("jump host of")
        ? 409
        : 400;
    sendJson(response, status, { error: redactOutput(message, store.getAllSecrets()) });
  }
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function methodNotAllowed(response: NodeHttp.ServerResponse, allow: string): void {
  response.setHeader("Allow", allow);
  sendJson(response, 405, { error: "Method not allowed" });
}

function readBearerToken(request: NodeHttp.IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/iu.exec(header.trim());
  return match?.[1];
}

function sendJson(response: NodeHttp.ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.writableEnded) return;
  const payload = JSON.stringify(body);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", Buffer.byteLength(payload));
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.end(payload);
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function readJsonBody(
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  emptyAsParseError = false,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      size += buffer.byteLength;
      if (size > MAX_BODY_BYTES) {
        sendJson(response, 413, { error: "Request body is too large" });
        request.resume();
        return undefined;
      }
      chunks.push(buffer);
    }
  } catch {
    sendJson(response, 400, { error: "Could not read request body" });
    return undefined;
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim() === "") {
    if (emptyAsParseError) {
      sendJson(response, 400, jsonRpcError(null, -32700, "Parse error"));
      return undefined;
    }
    return {};
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    sendJson(response, 400, { error: "Request body is not valid JSON" });
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarize(text: string, maximum = 200): string {
  const compact = text.replace(/\s+/gu, " ").trim();
  return compact.length > maximum ? `${compact.slice(0, maximum)}...` : compact;
}

function collectSecrets(body: Record<string, unknown>): string[] {
  const secrets: string[] = [];
  for (const key of ["password", "privateKey", "passphrase"]) {
    const value = body[key];
    if (typeof value === "string" && value.length >= 4) secrets.push(value);
  }
  return secrets;
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(maximum, Math.max(minimum, value));
}
