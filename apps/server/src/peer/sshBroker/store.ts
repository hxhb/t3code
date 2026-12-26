// oxlint-disable effecttsgo/node-builtin-import -- The broker is a standalone service that ships with no npm dependencies.
// oxlint-disable effecttsgo/global-date -- Audit entries and host timestamps are ISO wall-clock strings.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  decryptFromFile,
  encryptToFile,
  ensureStateDir,
  loadOrCreateMasterKey,
  writeFileAtomic,
} from "./crypto.ts";
import { validateBlockedPatterns } from "./policy.ts";
import type {
  AuditEntry,
  SanitizedAdminHost,
  SanitizedMcpHost,
  SshAuthType,
  SshHostInput,
  SshHostKeyPolicy,
  SshHostRecord,
  SshPermissionMode,
} from "./types.ts";

const HOST_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9.:_\-[\]%]*$/u;
const USERNAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const TOKEN_HEX = /^[0-9a-f]{64}$/u;
const PERMISSION_MODES = new Set<SshPermissionMode>(["read-only", "standard", "full"]);
const AUTH_TYPES = new Set<SshAuthType>(["password", "private-key"]);
const KEY_POLICIES = new Set<SshHostKeyPolicy>(["no", "accept-new", "yes"]);
const MAX_AUDIT_BYTES = 2 * 1024 * 1024;

export interface BrokerTokens {
  readonly adminToken: string;
  readonly mcpToken: string;
}

export interface StoreOptions {
  readonly stateDir: string;
}

export class SshBrokerStore {
  readonly stateDir: string;
  readonly hostsFile: string;
  readonly tokensFile: string;
  readonly auditFile: string;
  readonly knownHostsFile: string;
  private readonly key: Buffer;
  private tokens: BrokerTokens;
  private hosts: SshHostRecord[];

  constructor(options: StoreOptions) {
    this.stateDir = NodePath.resolve(options.stateDir);
    ensureStateDir(this.stateDir);
    this.hostsFile = NodePath.join(this.stateDir, "hosts.enc");
    this.tokensFile = NodePath.join(this.stateDir, "tokens.json");
    this.auditFile = NodePath.join(this.stateDir, "audit.jsonl");
    this.knownHostsFile = NodePath.join(this.stateDir, "known_hosts");
    this.key = loadOrCreateMasterKey(this.stateDir);
    this.tokens = this.loadOrCreateTokens();
    this.hosts = this.loadHosts();
    this.ensureKnownHosts();
  }

  getTokens(): BrokerTokens {
    return { ...this.tokens };
  }

  rotateMcpToken(): BrokerTokens {
    const tokens: BrokerTokens = { adminToken: this.tokens.adminToken, mcpToken: generateToken() };
    writeFileAtomic(this.tokensFile, `${JSON.stringify(tokens, null, 2)}\n`, 0o600);
    this.tokens = tokens;
    return { ...tokens };
  }

  listAdminHosts(): SanitizedAdminHost[] {
    return this.hosts.map((host) => ({
      ...sanitizeAdminHost(host),
      targetRef: this.targetRef(host),
    }));
  }

  listMcpHosts(): SanitizedMcpHost[] {
    return this.hosts.map((host) => ({
      ...sanitizeMcpHost(host),
      targetRef: this.targetRef(host),
    }));
  }

  targetRef(host: SshHostRecord): string {
    const chain = host.jumpHostId ? this.resolveJumpChain(host.id) : [host];
    const target = chain.map((entry) => [
      entry.id,
      entry.createdAt,
      entry.host,
      entry.port,
      entry.username,
    ]);
    return NodeCrypto.createHmac("sha256", this.key)
      .update("t3-ssh-target-v1:")
      .update(JSON.stringify(target))
      .digest("hex")
      .slice(0, 32);
  }

  getHost(id: string): SshHostRecord | undefined {
    return this.hosts.find((host) => host.id === id);
  }

  getAllSecrets(): string[] {
    const secrets = new Set<string>();
    for (const host of this.hosts) {
      for (const secret of [host.password, host.passphrase, host.privateKey]) {
        if (typeof secret === "string" && secret.length >= 4) secrets.add(secret);
      }
    }
    return [...secrets];
  }

  upsertHost(input: SshHostInput): SshHostRecord {
    const { record, existing } = this.prepareCandidate(input);
    const replaced =
      existing === undefined
        ? [...this.hosts, record]
        : this.hosts.map((host) => (host.id === record.id ? record : host));
    this.hosts = replaced;
    this.persistHosts();
    return record;
  }

  /**
   * Builds the host `upsertHost` would store and the jump chain it would connect through, without
   * touching the host list or `hosts.enc`. Secrets already saved for the same id are merged in, so
   * a draft edit that leaves a password or key blank still tests the stored credential.
   */
  resolveCandidateChain(input: SshHostInput): {
    readonly host: SshHostRecord;
    readonly chain: ReadonlyArray<SshHostRecord>;
  } {
    const { record } = this.prepareCandidate(input);
    const jumpHostId = record.jumpHostId;
    const chain: ReadonlyArray<SshHostRecord> =
      jumpHostId === undefined ? [record] : [...this.resolveJumpChain(jumpHostId), record];
    return { host: record, chain };
  }

  private prepareCandidate(input: SshHostInput): {
    readonly record: SshHostRecord;
    readonly existing: SshHostRecord | undefined;
  } {
    validateHostInput(input);
    const existing = this.getHost(input.id);
    const requestedJumpHostId = normalizeOptional(input.jumpHostId);
    const jumpHostId = input.jumpHostId === undefined ? existing?.jumpHostId : requestedJumpHostId;
    if (requestedJumpHostId !== undefined) {
      if (requestedJumpHostId === input.id) throw new Error("A host cannot jump through itself");
      if (this.getHost(requestedJumpHostId) === undefined) {
        throw new Error(`Jump host "${requestedJumpHostId}" does not exist`);
      }
      this.assertNoJumpCycle(input.id, requestedJumpHostId);
    }

    const now = new Date().toISOString();
    const wantsKey =
      normalizeOptional(input.privateKey) !== undefined ||
      normalizeOptional(input.privateKeyPath) !== undefined;
    const authType =
      input.authType ?? existing?.authType ?? (wantsKey ? "private-key" : "password");
    const password = mergeSecret(existing?.password, input.password);
    const privateKey = mergeSecret(existing?.privateKey, input.privateKey);
    const privateKeyPath = mergeSecret(existing?.privateKeyPath, input.privateKeyPath);
    const passphrase = mergeSecret(existing?.passphrase, input.passphrase);
    const defaultCwd =
      input.defaultCwd === undefined ? existing?.defaultCwd : optionalString(input.defaultCwd);
    const description =
      input.description === undefined ? existing?.description : optionalString(input.description);
    const record: SshHostRecord = {
      id: input.id,
      label: optionalString(input.label) ?? existing?.label ?? input.id,
      host: input.host.trim(),
      port: input.port ?? existing?.port ?? 22,
      username: input.username,
      authType,
      permissionMode: input.permissionMode ?? existing?.permissionMode ?? "standard",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(password !== undefined ? { password } : {}),
      ...(privateKey !== undefined ? { privateKey } : {}),
      ...(privateKeyPath !== undefined ? { privateKeyPath } : {}),
      ...(passphrase !== undefined ? { passphrase } : {}),
      ...(jumpHostId !== undefined ? { jumpHostId } : {}),
      ...(input.allowedCommands !== undefined
        ? { allowedCommands: [...input.allowedCommands] }
        : existing?.allowedCommands !== undefined
          ? { allowedCommands: existing.allowedCommands }
          : {}),
      ...(input.blockedPatterns !== undefined
        ? { blockedPatterns: [...input.blockedPatterns] }
        : existing?.blockedPatterns !== undefined
          ? { blockedPatterns: existing.blockedPatterns }
          : {}),
      ...(defaultCwd !== undefined ? { defaultCwd } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(input.tags !== undefined
        ? { tags: [...input.tags] }
        : existing?.tags !== undefined
          ? { tags: existing.tags }
          : {}),
      ...(input.strictHostKeyChecking !== undefined
        ? { strictHostKeyChecking: input.strictHostKeyChecking }
        : existing?.strictHostKeyChecking !== undefined
          ? { strictHostKeyChecking: existing.strictHostKeyChecking }
          : { strictHostKeyChecking: "no" }),
    };

    return { record, existing };
  }

  deleteHost(id: string): SshHostRecord {
    const host = this.getHost(id);
    if (host === undefined) throw new Error(`Host "${id}" does not exist`);
    const dependent = this.hosts.find((candidate) => candidate.jumpHostId === id);
    if (dependent !== undefined) {
      throw new Error(`Host "${id}" is used as the jump host of "${dependent.id}"`);
    }
    this.hosts = this.hosts.filter((candidate) => candidate.id !== id);
    this.persistHosts();
    return host;
  }

  resolveJumpChain(id: string): SshHostRecord[] {
    const chain: SshHostRecord[] = [];
    const seen = new Set<string>();
    let currentId: string | undefined = id;
    while (currentId !== undefined) {
      if (seen.has(currentId)) throw new Error(`Jump host cycle detected at "${currentId}"`);
      seen.add(currentId);
      const host = this.getHost(currentId);
      if (host === undefined) throw new Error(`Unknown host "${currentId}"`);
      chain.push(host);
      currentId = host.jumpHostId;
    }
    return chain.toReversed();
  }

  appendAudit(entry: AuditEntry): void {
    const line = `${JSON.stringify(entry)}\n`;
    const lineBytes = Buffer.byteLength(line);
    if (this.auditSize() + lineBytes > MAX_AUDIT_BYTES) this.compactAudit(lineBytes);
    NodeFS.appendFileSync(this.auditFile, line, { mode: 0o600 });
    NodeFS.chmodSync(this.auditFile, 0o600);
  }

  readAudit(limit = 50): AuditEntry[] {
    if (!NodeFS.existsSync(this.auditFile)) return [];
    const lines = this.readAuditTail()
      .split("\n")
      .filter((line) => line.trim() !== "");
    const tail = lines.slice(Math.max(0, lines.length - Math.max(1, limit)));
    const entries: AuditEntry[] = [];
    for (const line of tail) {
      try {
        entries.push(JSON.parse(line) as AuditEntry);
      } catch {
        continue;
      }
    }
    return entries.toReversed();
  }

  private auditSize(): number {
    try {
      return NodeFS.statSync(this.auditFile).size;
    } catch {
      return 0;
    }
  }

  /** Reads at most the newest `MAX_AUDIT_BYTES`, dropping a partial first line after a seek. */
  private readAuditTail(): string {
    const handle = NodeFS.openSync(this.auditFile, "r");
    try {
      const { size } = NodeFS.fstatSync(handle);
      const length = Math.min(size, MAX_AUDIT_BYTES);
      const start = size - length;
      const buffer = Buffer.alloc(length);
      NodeFS.readSync(handle, buffer, 0, length, start);
      const text = buffer.toString("utf8");
      if (start === 0) return text;
      const newline = text.indexOf("\n");
      return newline === -1 ? "" : text.slice(newline + 1);
    } finally {
      NodeFS.closeSync(handle);
    }
  }

  /** Keeps the newest complete records under the cap, leaving room for the line being appended. */
  private compactAudit(reservedBytes: number): void {
    if (!NodeFS.existsSync(this.auditFile)) return;
    const target = Math.max(MAX_AUDIT_BYTES - reservedBytes, MAX_AUDIT_BYTES / 2);
    const lines = this.readAuditTail()
      .split("\n")
      .filter((line) => line.trim() !== "");
    const kept: string[] = [];
    let bytes = 0;
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index] ?? "";
      const lineBytes = Buffer.byteLength(line) + 1;
      if (bytes + lineBytes > target) break;
      kept.push(line);
      bytes += lineBytes;
    }
    writeFileAtomic(
      this.auditFile,
      kept.length === 0 ? "" : `${kept.toReversed().join("\n")}\n`,
      0o600,
    );
  }

  private assertNoJumpCycle(id: string, jumpHostId: string): void {
    let currentId: string | undefined = jumpHostId;
    const seen = new Set<string>();
    while (currentId !== undefined) {
      if (currentId === id) {
        throw new Error(`Jump host chain for "${id}" is circular`);
      }
      if (seen.has(currentId)) {
        throw new Error(`Jump host chain for "${id}" already contains a cycle`);
      }
      seen.add(currentId);
      currentId = this.getHost(currentId)?.jumpHostId;
    }
  }

  private loadHosts(): SshHostRecord[] {
    if (!NodeFS.existsSync(this.hostsFile)) return [];
    const hosts = decryptFromFile<SshHostRecord[]>(this.hostsFile, this.key);
    if (!Array.isArray(hosts)) throw new Error("Encrypted host store is not an array");
    return hosts;
  }

  private persistHosts(): void {
    encryptToFile(this.hostsFile, this.key, this.hosts);
  }

  private loadOrCreateTokens(): BrokerTokens {
    if (NodeFS.existsSync(this.tokensFile)) {
      let parsed: Partial<BrokerTokens>;
      try {
        parsed = JSON.parse(NodeFS.readFileSync(this.tokensFile, "utf8")) as Partial<BrokerTokens>;
      } catch (error) {
        throw new Error(`Broker token file ${this.tokensFile} is not valid JSON`, {
          cause: error,
        });
      }
      if (isToken(parsed.adminToken) && isToken(parsed.mcpToken)) {
        NodeFS.chmodSync(this.tokensFile, 0o600);
        return { adminToken: parsed.adminToken, mcpToken: parsed.mcpToken };
      }
    }
    const tokens: BrokerTokens = {
      adminToken: generateToken(),
      mcpToken: generateToken(),
    };
    writeFileAtomic(this.tokensFile, `${JSON.stringify(tokens, null, 2)}\n`, 0o600);
    return tokens;
  }

  private ensureKnownHosts(): void {
    if (NodeFS.existsSync(this.knownHostsFile)) {
      NodeFS.chmodSync(this.knownHostsFile, 0o600);
      return;
    }
    writeFileAtomic(this.knownHostsFile, "", 0o600);
  }
}

function validateHostInput(input: SshHostInput): void {
  if (typeof input !== "object" || input === null) throw new Error("Host input must be an object");
  if (!HOST_ID.test(input.id ?? "")) {
    throw new Error("Host id must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/");
  }
  if ((input.id ?? "").includes("..")) {
    throw new Error('Host id must not contain ".."');
  }
  const host = typeof input.host === "string" ? input.host.trim() : "";
  if (host === "" || /\s/u.test(host) || host.startsWith("-") || !HOST_NAME.test(host)) {
    throw new Error(`Invalid SSH host "${String(input.host)}"`);
  }
  if (typeof input.username !== "string" || !USERNAME.test(input.username)) {
    throw new Error("Invalid SSH username");
  }
  if (
    input.port !== undefined &&
    (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
  ) {
    throw new Error("SSH port must be an integer between 1 and 65535");
  }
  if (input.permissionMode !== undefined && !PERMISSION_MODES.has(input.permissionMode)) {
    throw new Error(`Invalid permission mode "${String(input.permissionMode)}"`);
  }
  if (input.authType !== undefined && !AUTH_TYPES.has(input.authType)) {
    throw new Error(`Invalid auth type "${String(input.authType)}"`);
  }
  if (input.strictHostKeyChecking !== undefined && !KEY_POLICIES.has(input.strictHostKeyChecking)) {
    throw new Error(`Invalid strictHostKeyChecking "${String(input.strictHostKeyChecking)}"`);
  }
  for (const field of ["password", "privateKey", "privateKeyPath", "passphrase"] as const) {
    const value = input[field];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new Error(`${field} must be a string or null`);
    }
  }
  if (input.allowedCommands !== undefined) {
    if (
      !Array.isArray(input.allowedCommands) ||
      input.allowedCommands.some((entry) => typeof entry !== "string" || entry.trim() === "")
    ) {
      throw new Error("allowedCommands must be an array of non-empty strings");
    }
  }
  if (input.blockedPatterns !== undefined) {
    if (!Array.isArray(input.blockedPatterns)) throw new Error("blockedPatterns must be an array");
    validateBlockedPatterns(input.blockedPatterns);
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.some((entry) => typeof entry !== "string")) {
      throw new Error("tags must be an array of strings");
    }
  }
  if (input.defaultCwd !== undefined && /[\r\n]/u.test(input.defaultCwd)) {
    throw new Error("defaultCwd must be a single line");
  }
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_HEX.test(value);
}

function generateToken(): string {
  return NodeCrypto.randomBytes(32).toString("hex");
}

function optionalString(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim() === "" ? undefined : value;
}

function normalizeOptional(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function mergeSecret(
  existing: string | undefined,
  incoming: string | null | undefined,
): string | undefined {
  if (incoming === undefined) return existing;
  if (incoming === null || incoming === "") return undefined;
  return incoming;
}

export function sanitizeAdminHost(host: SshHostRecord): SanitizedAdminHost {
  return {
    id: host.id,
    label: host.label,
    host: host.host,
    port: host.port,
    username: host.username,
    authType: host.authType,
    hasPassword: typeof host.password === "string" && host.password !== "",
    hasPrivateKey:
      (typeof host.privateKey === "string" && host.privateKey !== "") ||
      (host.privateKeyPath ?? "") !== "",
    hasPassphrase: typeof host.passphrase === "string" && host.passphrase !== "",
    permissionMode: host.permissionMode,
    strictHostKeyChecking: host.strictHostKeyChecking ?? "no",
    createdAt: host.createdAt,
    updatedAt: host.updatedAt,
    ...(host.privateKeyPath !== undefined ? { privateKeyPath: host.privateKeyPath } : {}),
    ...(host.jumpHostId !== undefined ? { jumpHostId: host.jumpHostId } : {}),
    ...(host.allowedCommands !== undefined ? { allowedCommands: host.allowedCommands } : {}),
    ...(host.blockedPatterns !== undefined ? { blockedPatterns: host.blockedPatterns } : {}),
    ...(host.defaultCwd !== undefined ? { defaultCwd: host.defaultCwd } : {}),
    ...(host.description !== undefined ? { description: host.description } : {}),
    ...(host.tags !== undefined ? { tags: host.tags } : {}),
  };
}

function sanitizeMcpHost(host: SshHostRecord): SanitizedMcpHost {
  return {
    id: host.id,
    label: host.label,
    permissionMode: host.permissionMode,
    ...(host.description !== undefined ? { description: host.description } : {}),
    ...(host.tags !== undefined ? { tags: host.tags } : {}),
    ...(host.jumpHostId !== undefined ? { jumpHostId: host.jumpHostId } : {}),
    ...(host.defaultCwd !== undefined ? { defaultCwd: host.defaultCwd } : {}),
  };
}
