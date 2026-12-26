// oxlint-disable effecttsgo/node-builtin-import -- The broker drives the system OpenSSH client directly.
// oxlint-disable effecttsgo/global-date -- Latency and timeout tracking use wall-clock milliseconds.
// oxlint-disable effecttsgo/global-timers -- SSH child processes need a real timeout timer.
// oxlint-disable t3code/no-global-process-runtime -- This standalone broker has no Effect runtime to inject.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { redactOutput } from "./policy.ts";
import type { SshHostRecord } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const DEFAULT_TEST_TIMEOUT_MS = 35_000;

export interface SshExecOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** Internal: `readFile` truncates raw bytes before redacting. */
  readonly redact?: boolean;
}

export interface SshExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

export interface SshReadFileResult {
  readonly content: string;
  readonly truncated: boolean;
  readonly exitCode: number | null;
  readonly stderr: string;
}

export interface SshWriteFileResult {
  readonly bytesWritten: number;
  readonly exitCode: number | null;
  readonly stderr: string;
}

export interface SshConnectionTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly banner?: string;
  readonly error?: string;
}

export interface SshPlanHop {
  readonly id: string;
  readonly scriptPath?: string;
  readonly askpassPath?: string;
  readonly secretPath?: string;
  readonly keyPath?: string;
}

export interface SshExecutionPlanOptions {
  readonly chain: ReadonlyArray<SshHostRecord>;
  readonly remoteCommand: string;
  readonly stateDir: string;
  readonly sshBinary?: string;
  readonly tempRoot?: string;
}

export interface SshExecutionPlan {
  readonly tempDir: string;
  readonly sshBinary: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly remoteCommand: string;
  readonly hops: ReadonlyArray<SshPlanHop>;
  cleanup(): void;
}

export interface SshExecutorOptions {
  readonly stateDir: string;
  readonly sshBinary?: string;
  readonly redactSecrets?: () => ReadonlyArray<string>;
}

export function shellSingleQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

/** Quote a remote path, expanding `~` and `~/rest` so the remote shell, not the local one, does it. */
function shellQuoteRemotePath(value: string): string {
  if (value === "~") return '"$HOME"';
  if (value.startsWith("~/")) return `"$HOME/"${shellSingleQuote(value.slice(2))}`;
  return shellSingleQuote(value);
}

/** The largest prefix of `value` that fits `limit` bytes without splitting a UTF-8 character. */
function safeUtf8Prefix(value: Buffer, limit: number): string {
  if (value.byteLength <= limit) return value.toString("utf8");
  let end = limit;
  while (end > 0 && ((value[end] ?? 0) & 0xc0) === 0x80) end--;
  return value.subarray(0, end).toString("utf8");
}

export function windowsGitSsh(env: NodeJS.ProcessEnv, exists: (path: string) => boolean) {
  const roots = [
    env.ProgramFiles && NodePath.win32.join(env.ProgramFiles, "Git"),
    env.LOCALAPPDATA && NodePath.win32.join(env.LOCALAPPDATA, "Programs", "Git"),
    ...(env.PATH ?? "")
      .split(";")
      .filter((path) => /[\\/]Git[\\/]cmd[\\/]?$/iu.test(path))
      .map((path) => NodePath.win32.dirname(path)),
  ];
  for (const root of roots) {
    if (!root || !NodePath.win32.isAbsolute(root)) continue;
    const binary = NodePath.win32.join(root, "usr", "bin", "ssh.exe");
    if (exists(binary)) return binary;
  }
  return undefined;
}

const sshPath = (path: string) =>
  NodeOS.platform() === "win32" ? path.replaceAll("\\", "/") : path;

export function createSshExecutionPlan(options: SshExecutionPlanOptions): SshExecutionPlan {
  if (options.chain.length === 0) throw new Error("SSH chain is empty");
  const windows = NodeOS.platform() === "win32";
  const binary =
    options.sshBinary ??
    process.env.T3_SSH_BIN ??
    (windows ? windowsGitSsh(process.env, NodeFS.existsSync) : undefined);
  if (
    windows &&
    !binary &&
    (options.chain.length > 1 ||
      options.chain.some((host) => host.authType === "password" || host.passphrase))
  ) {
    throw new Error(
      "SSH passwords, passphrases and jump hosts require Git for Windows or a WSL backend.",
    );
  }
  const sshBinary = sshPath(binary ?? "ssh");
  const stateDir = NodePath.resolve(options.stateDir);
  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const knownHostsFile = sshPath(NodePath.join(stateDir, "known_hosts"));
  if (knownHostsFile.includes('"') || /[\r\n]/u.test(knownHostsFile)) {
    throw new Error("The broker state directory must not contain quotes or newlines");
  }
  if (!NodeFS.existsSync(knownHostsFile)) {
    try {
      NodeFS.writeFileSync(knownHostsFile, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const tempDir = NodeFS.mkdtempSync(NodePath.join(options.tempRoot ?? NodeOS.tmpdir(), "t3-ssh-"));
  NodeFS.chmodSync(tempDir, 0o700);

  const hops: SshPlanHop[] = [];
  const scriptPaths: string[] = [];
  const argsByHop: string[][] = [];
  const askpassByHop: Array<string | undefined> = [];

  try {
    for (let index = 0; index < options.chain.length; index++) {
      const host = options.chain[index];
      if (host === undefined) throw new Error("SSH chain contains an empty entry");
      const prepared = prepareHopFiles(tempDir, host, index);
      askpassByHop.push(prepared.askpassPath);
      const proxyCommand =
        index === 0 ? undefined : `${shellSingleQuote(scriptPaths[index - 1] ?? "")} %h %p`;
      argsByHop.push(hopArguments(host, knownHostsFile, prepared.keyArgument, proxyCommand));
      const scriptPath =
        index < options.chain.length - 1
          ? writeHopScript(tempDir, index, sshBinary, argsByHop[index] ?? [], prepared.askpassPath)
          : undefined;
      if (scriptPath !== undefined) scriptPaths[index] = scriptPath;
      hops.push({
        id: host.id,
        ...(prepared.askpassPath !== undefined ? { askpassPath: prepared.askpassPath } : {}),
        ...(prepared.secretPath !== undefined ? { secretPath: prepared.secretPath } : {}),
        ...(prepared.keyPath !== undefined ? { keyPath: prepared.keyPath } : {}),
        ...(scriptPath !== undefined ? { scriptPath } : {}),
      });
    }

    const targetIndex = options.chain.length - 1;
    const targetAskpass = askpassByHop[targetIndex];
    const args = [...(argsByHop[targetIndex] ?? []), options.remoteCommand];
    const env: Record<string, string> = {};
    if (windows && binary) env.PATH = `${NodePath.dirname(binary)};${process.env.PATH ?? ""}`;
    if (targetAskpass !== undefined) {
      env.SSH_ASKPASS = targetAskpass;
      env.SSH_ASKPASS_REQUIRE = "force";
      env.DISPLAY = "none";
    }
    return {
      tempDir,
      sshBinary,
      args,
      env,
      remoteCommand: options.remoteCommand,
      hops,
      cleanup: () => NodeFS.rmSync(tempDir, { recursive: true, force: true }),
    };
  } catch (error) {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

interface PreparedHop {
  readonly askpassPath?: string;
  readonly secretPath?: string;
  readonly keyPath?: string;
  readonly keyArgument?: string;
}

function prepareHopFiles(tempDir: string, host: SshHostRecord, index: number): PreparedHop {
  let keyPath: string | undefined;
  let keyArgument: string | undefined;
  if (host.privateKey !== undefined && host.privateKey !== "") {
    keyPath = sshPath(NodePath.join(tempDir, `hop-${index}.key`));
    const normalizedKey = `${host.privateKey.replace(/\r\n?/gu, "\n").trimEnd()}\n`;
    NodeFS.writeFileSync(keyPath, normalizedKey, { mode: 0o600 });
    NodeFS.chmodSync(keyPath, 0o600);
    keyArgument = keyPath;
  } else if (host.privateKeyPath !== undefined && host.privateKeyPath !== "") {
    keyArgument = sshPath(host.privateKeyPath);
  }

  const secret = host.authType === "password" ? host.password : host.passphrase;
  if (host.authType === "password" && (secret === undefined || secret === "")) {
    throw new Error(`Host "${host.id}" uses password auth but has no password`);
  }
  if (host.authType === "private-key" && keyArgument === undefined) {
    throw new Error(`Host "${host.id}" uses private key auth but has no private key`);
  }

  if (secret === undefined || secret === "") {
    if (keyArgument === undefined) return {};
    return keyPath === undefined ? { keyArgument } : { keyPath, keyArgument };
  }
  const secretPath = sshPath(NodePath.join(tempDir, `hop-${index}.secret`));
  NodeFS.writeFileSync(secretPath, `${secret}\n`, { mode: 0o600 });
  NodeFS.chmodSync(secretPath, 0o600);
  const askpassPath = sshPath(NodePath.join(tempDir, `hop-${index}.askpass`));
  NodeFS.writeFileSync(
    askpassPath,
    [
      "#!/bin/sh",
      'case "$1" in',
      '  *"continue connecting"*|*"yes/no"*)',
      "    printf 'yes\\n'",
      "    ;;",
      "  *)",
      `    cat ${shellSingleQuote(secretPath)}`,
      "    ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  NodeFS.chmodSync(askpassPath, 0o700);
  const keyFields =
    keyArgument === undefined
      ? {}
      : keyPath === undefined
        ? { keyArgument }
        : { keyPath, keyArgument };
  return {
    askpassPath,
    secretPath,
    ...keyFields,
  };
}

function hopArguments(
  host: SshHostRecord,
  knownHostsFile: string,
  keyArgument: string | undefined,
  proxyCommand: string | undefined,
): string[] {
  const keyPolicy = host.strictHostKeyChecking ?? "no";
  const args = ["-T", "-p", String(host.port), "-o", "ConnectTimeout=15"];
  if (keyPolicy === "no") {
    args.push(
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "-o",
      "LogLevel=ERROR",
    );
  } else {
    args.push(
      "-o",
      `UserKnownHostsFile="${knownHostsFile}"`,
      "-o",
      `StrictHostKeyChecking=${keyPolicy}`,
    );
  }
  args.push("-o", "GSSAPIAuthentication=no");
  if (host.authType === "password") {
    args.push(
      "-o",
      "BatchMode=no",
      "-o",
      "PasswordAuthentication=yes",
      "-o",
      "KbdInteractiveAuthentication=yes",
      "-o",
      "PreferredAuthentications=password,keyboard-interactive",
      "-o",
      "PubkeyAuthentication=no",
      "-o",
      "NumberOfPasswordPrompts=1",
    );
  } else {
    const batchMode = host.passphrase === undefined || host.passphrase === "" ? "yes" : "no";
    args.push(
      "-o",
      `BatchMode=${batchMode}`,
      "-o",
      "PubkeyAuthentication=yes",
      "-o",
      "PasswordAuthentication=no",
      "-o",
      "KbdInteractiveAuthentication=no",
      "-o",
      "PreferredAuthentications=publickey",
      "-o",
      "IdentitiesOnly=yes",
    );
    if (keyArgument !== undefined) args.push("-i", keyArgument);
  }
  if (proxyCommand !== undefined) args.push("-o", `ProxyCommand=${proxyCommand}`);
  args.push(`${host.username}@${host.host}`);
  return args;
}

function writeHopScript(
  tempDir: string,
  index: number,
  sshBinary: string,
  hopArgs: ReadonlyArray<string>,
  askpassPath: string | undefined,
): string {
  const quotedArgs = hopArgs.map(shellSingleQuote).join(" ");
  const prefix =
    askpassPath === undefined
      ? `exec env -u SSH_ASKPASS -u SSH_ASKPASS_REQUIRE ${shellSingleQuote(sshBinary)}`
      : `exec env SSH_ASKPASS=${shellSingleQuote(askpassPath)} SSH_ASKPASS_REQUIRE=force DISPLAY=none ${shellSingleQuote(sshBinary)}`;
  const scriptPath = sshPath(NodePath.join(tempDir, `hop-${index}.sh`));
  NodeFS.writeFileSync(scriptPath, `#!/bin/sh\n${prefix} ${quotedArgs} -W "$1:$2"\n`, {
    mode: 0o700,
  });
  NodeFS.chmodSync(scriptPath, 0o700);
  return scriptPath;
}

function enrichAuthErrorStderr(stderr: string, chain: ReadonlyArray<SshHostRecord>): string {
  if (!/permission denied/iu.test(stderr)) return stderr;
  const target = chain[chain.length - 1];
  if (target === undefined) return stderr;
  const address = `${target.username}@${target.host}:${String(target.port)}`;
  const hint =
    target.authType === "password"
      ? `[t3-ssh hint] Password authentication was rejected for ${address}. Verify the password/username/port and check whether the remote sshd disables password login (e.g. PermitRootLogin prohibit-password or PasswordAuthentication no).`
      : `[t3-ssh hint] Public key authentication was rejected for ${address}. Verify that the matching public key is in remote ~/.ssh/authorized_keys, and provide a passphrase if the private key is encrypted.`;
  const separator = stderr === "" || stderr.endsWith("\n") ? "" : "\n";
  return `${stderr}${separator}${hint}\n`;
}

interface RawResult {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

export class SshExecutor {
  private readonly stateDir: string;
  private readonly sshBinary: string | undefined;
  private readonly redactSecrets: () => ReadonlyArray<string>;
  private readonly activeChildren = new Set<NodeChildProcess.ChildProcess>();
  private readonly activePlans = new Set<SshExecutionPlan>();

  constructor(options: SshExecutorOptions) {
    this.stateDir = NodePath.resolve(options.stateDir);
    this.sshBinary = options.sshBinary ?? process.env.T3_SSH_BIN;
    this.redactSecrets = options.redactSecrets ?? (() => []);
  }

  async execCommand(
    chain: ReadonlyArray<SshHostRecord>,
    command: string,
    options: SshExecOptions = {},
  ): Promise<SshExecResult> {
    if (typeof command !== "string" || command.trim() === "") {
      throw new Error("command must be a non-empty string");
    }
    const wrapped =
      options.cwd === undefined
        ? command
        : `cd ${shellSingleQuote(assertSingleLine(options.cwd, "cwd"))} && { ${command}\n}`;
    const startedAt = Date.now();
    const plan = createSshExecutionPlan({
      chain,
      remoteCommand: wrapped,
      stateDir: this.stateDir,
      ...(this.sshBinary ? { sshBinary: this.sshBinary } : {}),
    });
    try {
      const raw = await this.runPlan(plan, {
        timeoutMs: clamp(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000, 300_000),
        maxOutputBytes: clamp(
          options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
          1_024,
          10 * 1024 * 1024,
        ),
      });
      const rawStderr = raw.stderr.toString("utf8");
      const stderr = raw.exitCode === 255 ? enrichAuthErrorStderr(rawStderr, chain) : rawStderr;
      return {
        stdout:
          options.redact === false
            ? raw.stdout.toString("utf8")
            : this.redact(raw.stdout.toString("utf8")),
        stderr: this.redact(stderr),
        exitCode: raw.exitCode,
        signal: raw.signal,
        durationMs: Date.now() - startedAt,
        truncated: raw.truncated,
        timedOut: raw.timedOut,
      };
    } catch (error) {
      throw new Error(this.redact(errorMessage(error)), { cause: error });
    } finally {
      plan.cleanup();
    }
  }

  async readFile(
    chain: ReadonlyArray<SshHostRecord>,
    remotePath: string,
    maxBytes = DEFAULT_MAX_OUTPUT_BYTES,
  ): Promise<SshReadFileResult> {
    const limit = clamp(maxBytes, 1, 10 * 1024 * 1024);
    const result = await this.execCommand(
      chain,
      `head -c ${limit + 1} -- ${shellQuoteRemotePath(assertSingleLine(remotePath, "path"))}`,
      { maxOutputBytes: limit + 1, redact: false },
    );
    const full = Buffer.from(result.stdout, "utf8");
    const truncated = result.truncated || full.byteLength > limit;
    return {
      content: this.redact(safeUtf8Prefix(full, limit)),
      truncated,
      exitCode: result.exitCode,
      stderr: result.stderr,
    };
  }

  async writeFile(
    chain: ReadonlyArray<SshHostRecord>,
    remotePath: string,
    content: string,
    mode?: string,
  ): Promise<SshWriteFileResult> {
    const path = shellQuoteRemotePath(assertSingleLine(remotePath, "path"));
    let command = `umask 077 && cat > ${path}`;
    if (mode !== undefined) {
      if (!/^[0-7]{3,4}$/u.test(mode)) throw new Error("mode must be an octal file mode");
      command += ` && chmod ${mode} ${path}`;
    }
    const plan = createSshExecutionPlan({
      chain,
      remoteCommand: command,
      stateDir: this.stateDir,
      ...(this.sshBinary ? { sshBinary: this.sshBinary } : {}),
    });
    try {
      const raw = await this.runPlan(plan, {
        stdin: content,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
      });
      return {
        bytesWritten: Buffer.byteLength(content, "utf8"),
        exitCode: raw.exitCode,
        stderr: this.redact(raw.stderr.toString("utf8")),
      };
    } catch (error) {
      throw new Error(this.redact(errorMessage(error)), { cause: error });
    } finally {
      plan.cleanup();
    }
  }

  async testConnection(
    chain: ReadonlyArray<SshHostRecord>,
    options: {
      readonly extraSecrets?: readonly string[];
      readonly timeoutMs?: number;
    } = {},
  ): Promise<SshConnectionTestResult> {
    const startedAt = Date.now();
    const extraSecrets = options.extraSecrets ?? [];
    try {
      const result = await this.execCommand(chain, "echo ok && uname -sn", {
        timeoutMs: options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
      });
      const lines = result.stdout.trim().split("\n");
      const ok = result.exitCode === 0 && lines[0] === "ok";
      const banner = lines.slice(1).join(" ").trim();
      return {
        ok,
        latencyMs: Date.now() - startedAt,
        ...(banner !== "" ? { banner } : {}),
        ...(ok
          ? {}
          : {
              error: this.redactWith(
                result.stderr.trim() || `ssh exited with code ${String(result.exitCode)}`,
                extraSecrets,
              ),
            }),
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: this.redactWith(errorMessage(error), extraSecrets),
      };
    }
  }

  /** Stops every SSH process group this executor started and removes their temporary files. */
  dispose(): void {
    for (const child of this.activeChildren) killProcessTree(child, "SIGKILL");
    this.activeChildren.clear();
    for (const plan of this.activePlans) plan.cleanup();
    this.activePlans.clear();
  }

  private runPlan(
    plan: SshExecutionPlan,
    options: {
      readonly stdin?: string;
      readonly timeoutMs: number;
      readonly maxOutputBytes: number;
    },
  ): Promise<RawResult> {
    const startedAt = Date.now();
    this.activePlans.add(plan);
    return new Promise<RawResult>((resolve, reject) => {
      const child = NodeChildProcess.spawn(plan.sshBinary, [...plan.args], {
        env: { ...process.env, ...plan.env },
        detached: NodeOS.platform() !== "win32",
        windowsHide: true,
        stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      this.activeChildren.add(child);
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;
      const limit = options.maxOutputBytes;
      const collect = (chunks: Buffer[], chunk: Buffer, used: number): number => {
        const remaining = limit - used;
        if (remaining <= 0) {
          truncated = true;
          return used;
        }
        if (chunk.byteLength > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          truncated = true;
          return limit;
        }
        chunks.push(chunk);
        return used + chunk.byteLength;
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes = collect(stdout, chunk, stdoutBytes);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes = collect(stderr, chunk, stderrBytes);
      });
      child.stdin?.on("error", () => {});
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, "SIGKILL");
      }, options.timeoutMs);
      const settle = (callback: () => void) => {
        clearTimeout(timer);
        this.activeChildren.delete(child);
        this.activePlans.delete(plan);
        plan.cleanup();
        callback();
      };
      child.once("error", (error) => {
        settle(() => reject(new Error(errorMessage(error))));
      });
      child.once("close", (code, signal) => {
        settle(() =>
          resolve({
            stdout: Buffer.concat(stdout),
            stderr: Buffer.concat(stderr),
            exitCode: code,
            signal,
            durationMs: Date.now() - startedAt,
            truncated,
            timedOut,
          }),
        );
      });
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
  }

  private redact(text: string): string {
    return redactOutput(text, this.redactSecrets());
  }

  private redactWith(text: string, extraSecrets: ReadonlyArray<string>): string {
    return redactOutput(text, [...this.redactSecrets(), ...extraSecrets]);
  }
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

function killProcessTree(child: NodeChildProcess.ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || NodeOS.platform() === "win32") {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process already exited.
    }
  }
}

function assertSingleLine(value: string, label: string): string {
  if (value.trim() === "" || /[\r\n]/u.test(value)) {
    throw new Error(`${label} must be a single non-empty line`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
