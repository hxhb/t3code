// oxlint-disable effecttsgo/node-builtin-import -- Remote paths follow POSIX rules, not the host's.
import * as NodePath from "node:path";

import type { SshPermissionMode } from "./types.ts";

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface CommandPolicyHost {
  readonly permissionMode: SshPermissionMode;
  readonly allowedCommands?: ReadonlyArray<string>;
  readonly blockedPatterns?: ReadonlyArray<string>;
}

const ALLOWED = { allowed: true } as const;
const deny = (reason: string): PolicyDecision => ({ allowed: false, reason });

const READ_ONLY_COMMANDS = new Set([
  "ls",
  "ll",
  "pwd",
  "whoami",
  "id",
  "uname",
  "hostname",
  "uptime",
  "date",
  "df",
  "du",
  "free",
  "ps",
  "ss",
  "netstat",
  "ip",
  "ifconfig",
  "ping",
  "dig",
  "nslookup",
  "host",
  "cat",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "awk",
  "stat",
  "file",
  "which",
  "find",
  "top",
  "journalctl",
  "systemctl",
  "docker",
  "kubectl",
  "git",
  "nginx",
  "curl",
]);

const SYSTEMCTL_READ_ONLY = new Set([
  "status",
  "is-active",
  "is-enabled",
  "list-units",
  "list-timers",
  "cat",
  "show",
]);
const DOCKER_READ_ONLY = new Set(["ps", "logs", "inspect", "stats", "images", "version", "info"]);
const DOCKER_GROUPED_READ_ONLY = new Map([
  ["network", "ls"],
  ["volume", "ls"],
]);
const KUBECTL_READ_ONLY = new Set(["get", "describe", "logs", "top", "version"]);
const GIT_READ_ONLY = new Set(["status", "log", "diff", "branch", "show", "rev-parse", "tag"]);
const GIT_BRANCH_WRITES = new Set(["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C"]);
const GIT_TAG_WRITES = new Set([
  "-d",
  "--delete",
  "-a",
  "--annotate",
  "-s",
  "--sign",
  "-f",
  "--force",
  "-m",
  "--message",
  "-F",
  "--file",
  "-u",
  "--local-user",
]);
const FIND_WRITE_FLAGS = /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf)$/u;
const CURL_WRITE_FLAGS = new Set([
  "-o",
  "-O",
  "-T",
  "-d",
  "-F",
  "--output",
  "--remote-name",
  "--upload-file",
  "--data",
  "--data-ascii",
  "--data-binary",
  "--data-raw",
  "--data-urlencode",
  "--form",
  "--form-string",
]);
const CURL_SAFE_READ_METHODS = new Set(["GET", "HEAD"]);
const isSafeReadMethod = (method: string): boolean =>
  CURL_SAFE_READ_METHODS.has(method.toUpperCase());
const CURL_DENY_LONG = new Set([
  "--json",
  "--dump-header",
  "--cookie-jar",
  "--trace",
  "--trace-ascii",
  "--config",
]);
const IP_OBJECTS = new Set(["addr", "route", "link", "neigh", "rule"]);
const IP_READ_ACTIONS = new Set(["show", "list", "get", "ls"]);
const IP_WRITE_ACTIONS = new Set([
  "add",
  "del",
  "delete",
  "set",
  "change",
  "replace",
  "flush",
  "append",
  "prepend",
]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const PRIVATE_KEY_PATH = /(?:^|[\s'"=:])(?:~|\/root|\/home\/[^/\s]+)?\/?\.ssh\/id_[A-Za-z0-9_]+/u;
const SHADOW_PATH = /(?:^|[\s'"=:])\/etc\/shadow\b/u;
const SSH_IDENTITY_PATH = /(?:^|\/)\.ssh\/id_[A-Za-z0-9_]+/u;

const CRITICAL_DELETE_ROOTS = [
  "/",
  "~",
  "/etc",
  "/usr",
  "/var",
  "/boot",
  "/home",
  "/root",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/opt",
  "/srv",
  "/dev",
];

const STANDARD_BLOCKED: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/u,
    reason: "fork bomb",
  },
  {
    pattern: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash)\b/u,
    reason: "piping a download straight into a shell",
  },
  {
    pattern: /\bmkfs(?:\.[a-z0-9]+)?\b|\bwipefs\b|\bfdisk\b|\bparted\b|\bshred\b/u,
    reason: "disk formatting or destruction tooling",
  },
  {
    pattern: /\bdd\b[^\n]*\bof=\s*\/dev\//u,
    reason: "raw write to a block device",
  },
  {
    pattern: />\s*\/dev\/(?:sd|nvme|vd|hd|xvd)/u,
    reason: "redirection onto a block device",
  },
  {
    pattern: /(?:^|[;&|(\s])(?:shutdown|reboot|poweroff|halt)(?:\s|$)/u,
    reason: "host shutdown or reboot",
  },
  {
    pattern: /\binit\s+[06]\b|\bsystemctl\s+(?:poweroff|reboot|halt|kexec)\b/u,
    reason: "host shutdown or reboot",
  },
  {
    pattern: /\bchmod\s+(?:-[A-Za-z]+\s+)*0?777\s+\/(?:\s|$|;)/u,
    reason: "making the filesystem root world writable",
  },
  {
    pattern:
      /\bchmod\s+-[A-Za-z]*R[A-Za-z]*\s+0?777\s+\/(?:etc|usr|var|boot|home|root|bin|sbin|lib)\b/u,
    reason: "recursively making a system directory world writable",
  },
  {
    pattern: /\bchown\s+(?:-R|--recursive)\s+\S+\s+\/(?:\s|$|;)/u,
    reason: "recursively taking ownership of the filesystem root",
  },
  {
    pattern: /\biptables\s+-F\b/u,
    reason: "flushing the firewall",
  },
  {
    pattern: /\bnft\s+flush\b|\bufw\s+disable\b/u,
    reason: "disabling the firewall",
  },
  {
    pattern: /(?:^|[\s;&|])passwd(?:\s|$)|(?:^|[\s;&|])userdel(?:\s|$)/u,
    reason: "changing account credentials",
  },
  {
    pattern: /\b(?:etc\/sudoers(?:\.d)?|etc\/ssh\/sshd_config|\.ssh\/authorized_keys)\b/u,
    reason: "modifying SSH or sudo access control",
  },
  {
    pattern: /\b(?:etc\/shadow)\b/u,
    reason: "reading the shadow password database",
  },
];

const PROTECTED_WRITE_PATHS = [
  "/etc/sudoers",
  "/etc/sudoers.d",
  "/etc/shadow",
  "/etc/ssh/sshd_config",
];

export function validateBlockedPatterns(patterns: ReadonlyArray<string>): void {
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.trim() === "") {
      throw new Error("blockedPatterns entries must be non-empty strings");
    }
    try {
      RegExp(pattern, "u");
    } catch (error) {
      throw new Error(
        `Invalid blockedPatterns regular expression "${pattern}": ${(error as Error).message}`,
        {
          cause: error,
        },
      );
    }
  }
}

export function matchesBlockedPatterns(
  patterns: ReadonlyArray<string> | undefined,
  command: string,
): string | undefined {
  for (const pattern of patterns ?? []) {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, "u");
    } catch {
      continue;
    }
    if (regex.test(command)) return pattern;
  }
  return undefined;
}

export function evaluateCommandPolicy(
  host: CommandPolicyHost,
  command: string,
  cwd?: string,
): PolicyDecision {
  if (typeof command !== "string" || command.trim() === "") {
    return deny("command must be a non-empty string");
  }
  if (cwd !== undefined && isSensitiveRemotePath(cwd)) {
    return deny("the working directory points at a protected file");
  }
  const blocked = matchesBlockedPatterns(host.blockedPatterns, command);
  if (blocked !== undefined) {
    return deny(`blocked by host pattern: ${blocked}`);
  }
  if (host.permissionMode === "read-only") return evaluateReadOnlyCommand(host, command, cwd);
  if (host.permissionMode === "standard") return evaluateStandardCommand(command);
  return ALLOWED;
}

export function evaluateWritePolicy(host: CommandPolicyHost, remotePath: string): PolicyDecision {
  if (typeof remotePath !== "string" || remotePath.trim() === "") {
    return deny("path must be a non-empty string");
  }
  const blocked = matchesBlockedPatterns(host.blockedPatterns, remotePath);
  if (blocked !== undefined) {
    return deny(`blocked by host pattern: ${blocked}`);
  }
  if (host.permissionMode === "read-only") {
    return deny("host is in read-only mode");
  }
  if (host.permissionMode === "standard") {
    const normalized = normalizeRemotePath(remotePath);
    if (normalized.endsWith("/authorized_keys") || normalized.endsWith(".ssh/authorized_keys")) {
      return deny("writing authorized_keys is not allowed in standard mode");
    }
    for (const protectedPath of PROTECTED_WRITE_PATHS) {
      if (normalized === protectedPath || normalized.startsWith(`${protectedPath}/`)) {
        return deny(`writing ${protectedPath} is not allowed in standard mode`);
      }
    }
  }
  return ALLOWED;
}

export function redactOutput(text: string, secretsToRedact: ReadonlyArray<string>): string {
  let redacted = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    "[REDACTED_PRIVATE_KEY]",
  );
  for (const secret of secretsToRedact) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    redacted = redacted.split(secret).join("[REDACTED_SECRET]");
  }
  return redacted
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu, "[REDACTED_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, "[REDACTED_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED_TOKEN]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, "[REDACTED_TOKEN]")
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/gu, "[REDACTED_TOKEN]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/giu, "Bearer [REDACTED_TOKEN]");
}

function evaluateReadOnlyCommand(
  host: CommandPolicyHost,
  command: string,
  cwd: string | undefined,
): PolicyDecision {
  if (/[\n\r]/u.test(command)) return deny("multi-line commands are not allowed in read-only mode");
  if (command.includes("\u0060") || command.includes("$(")) {
    return deny("command substitution is not allowed in read-only mode");
  }
  if (command.includes(">")) return deny("output redirection is not allowed in read-only mode");
  if (command.includes("<")) return deny("input redirection is not allowed in read-only mode");

  const split = splitSegments(command);
  if ("error" in split) return deny(split.error);

  for (const segment of split.segments) {
    const tokens = tokenize(segment);
    if (tokens === undefined) return deny("unbalanced quotes in command");
    const commandTokens = skipAssignments(tokens);
    if (commandTokens.length === 0) return deny("command contains only variable assignments");
    const decision = checkReadOnlySegment(host, commandTokens, cwd);
    if (!decision.allowed) return decision;
  }
  return ALLOWED;
}

function checkReadOnlySegment(
  host: CommandPolicyHost,
  tokens: ReadonlyArray<string>,
  cwd: string | undefined,
): PolicyDecision {
  const name = tokens[0] ?? "";
  if (name === "sudo" || name === "su") {
    return deny("privilege escalation is not allowed in read-only mode");
  }
  for (const token of tokens) {
    if (isSensitiveRemotePath(token, cwd)) {
      return deny("reading a protected file is not allowed");
    }
  }
  const segmentText = tokens.join(" ");
  const extraAllowed = (host.allowedCommands ?? []).some((prefix) => {
    const normalized = prefix.trim().replace(/\s+/gu, " ");
    if (normalized === "") return false;
    return segmentText === normalized || segmentText.startsWith(`${normalized} `);
  });
  if (extraAllowed) return ALLOWED;
  if (!READ_ONLY_COMMANDS.has(name)) {
    return deny(`"${name}" is not allowed in read-only mode`);
  }
  return checkReadOnlyCommandArguments(name, tokens);
}

function checkReadOnlyCommandArguments(
  name: string,
  tokens: ReadonlyArray<string>,
): PolicyDecision {
  const args = tokens.slice(1);
  if (name === "find") {
    const writeFlag = args.find((argument) => FIND_WRITE_FLAGS.test(argument));
    if (writeFlag !== undefined) return deny(`find ${writeFlag} is not allowed in read-only mode`);
  }
  if (name === "top" && !args.includes("-b")) {
    return deny("top is only allowed in batch mode (-b)");
  }
  if (name === "sort") {
    for (const argument of args) {
      if (argument === "--") break;
      if (argument === "--output" || argument.startsWith("--output=")) {
        return deny("sort --output is not allowed in read-only mode");
      }
      if (/^-[^-]/u.test(argument) && argument.slice(1).includes("o")) {
        return deny(`sort ${argument} is not allowed in read-only mode`);
      }
    }
  }
  if (name === "ip") {
    const valueFlags = new Set(["-f", "-family", "-n", "-netns"]);
    const positional: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const argument = args[index] ?? "";
      if (argument === "--") continue;
      if (argument.startsWith("-")) {
        if (valueFlags.has(argument)) index++;
        continue;
      }
      positional.push(argument);
    }
    const object = positional[0];
    if (object === undefined || !IP_OBJECTS.has(object)) {
      return deny(`ip ${object ?? "(none)"} is not allowed in read-only mode`);
    }
    const action = positional[1];
    if (action !== undefined && (IP_WRITE_ACTIONS.has(action) || !IP_READ_ACTIONS.has(action))) {
      return deny(`ip ${object} ${action} is not allowed in read-only mode`);
    }
  }
  if (name === "ifconfig") {
    if (args.length === 0) return ALLOWED;
    if (args.length === 1) {
      const only = args[0] ?? "";
      if (only === "-a" || only === "-s" || !only.startsWith("-")) return ALLOWED;
    }
    return deny("ifconfig only supports a read-only query in read-only mode");
  }
  if (name === "systemctl") {
    const subcommand = args[0] ?? "";
    if (!SYSTEMCTL_READ_ONLY.has(subcommand)) {
      return deny(`systemctl ${subcommand || "(none)"} is not allowed in read-only mode`);
    }
  }
  if (name === "docker") {
    const subcommand = args[0] ?? "";
    const grouped = DOCKER_GROUPED_READ_ONLY.get(subcommand);
    if (grouped !== undefined) {
      if (args[1] !== grouped)
        return deny(`docker ${subcommand} ${args[1] ?? ""} is not allowed in read-only mode`);
    } else if (!DOCKER_READ_ONLY.has(subcommand)) {
      return deny(`docker ${subcommand || "(none)"} is not allowed in read-only mode`);
    }
  }
  if (name === "kubectl") {
    const subcommand = args[0] ?? "";
    if (!KUBECTL_READ_ONLY.has(subcommand)) {
      return deny(`kubectl ${subcommand || "(none)"} is not allowed in read-only mode`);
    }
  }
  if (name === "git") {
    const subcommand = args[0] ?? "";
    if (!GIT_READ_ONLY.has(subcommand)) {
      return deny(`git ${subcommand || "(none)"} is not allowed in read-only mode`);
    }
    const rest = args.slice(1);
    if (subcommand === "diff" || subcommand === "log") {
      const output = rest.find(
        (argument) => argument === "--output" || argument.startsWith("--output="),
      );
      if (output !== undefined) {
        return deny(`git ${subcommand} ${output} is not allowed in read-only mode`);
      }
    }
    if (subcommand === "tag") {
      const write = rest.find((argument) => GIT_TAG_WRITES.has(argument));
      if (write !== undefined) {
        return deny(`git tag ${write} is not allowed in read-only mode`);
      }
      const lists = rest.includes("-l") || rest.includes("--list");
      if (!lists && rest.some((argument) => !argument.startsWith("-"))) {
        return deny("creating or moving a git tag is not allowed in read-only mode");
      }
    }
    if (subcommand === "branch") {
      const branchWrite = rest.find((argument) => GIT_BRANCH_WRITES.has(argument));
      if (branchWrite !== undefined)
        return deny(`git branch ${branchWrite} is not allowed in read-only mode`);
      if (rest.some((argument) => !argument.startsWith("-"))) {
        return deny("creating or renaming a git branch is not allowed in read-only mode");
      }
    }
  }
  if (name === "nginx") {
    if (args.length === 0 || args.some((argument) => argument !== "-t" && argument !== "-T")) {
      return deny("nginx is only allowed as nginx -t in read-only mode");
    }
  }
  if (name === "curl") {
    for (let index = 0; index < args.length; index++) {
      const argument = args[index] ?? "";
      const [flag, inlineValue] = argument.split("=", 2) as [string, string | undefined];
      if (CURL_WRITE_FLAGS.has(flag)) return deny(`curl ${flag} is not allowed in read-only mode`);
      if (/^-[A-Za-z]*[oOTdF][A-Za-z]*$/u.test(argument)) {
        return deny(`curl ${argument} is not allowed in read-only mode`);
      }
      if (CURL_DENY_LONG.has(flag)) {
        return deny(`curl ${flag} is not allowed in read-only mode`);
      }
      if (flag === "--request") {
        const method = inlineValue ?? args[index + 1];
        if (method === undefined || !isSafeReadMethod(method)) {
          return deny(`curl ${method ?? "(missing)"} requests are not allowed in read-only mode`);
        }
      }
      if (argument.startsWith("-") && !argument.startsWith("--")) {
        const short = argument.slice(1);
        if (/[DcK]/u.test(short)) {
          return deny(`curl ${argument} is not allowed in read-only mode`);
        }
        if (short.includes("X")) {
          const method = short.slice(short.indexOf("X") + 1) || args[index + 1];
          if (method === undefined || !isSafeReadMethod(method)) {
            return deny(`curl ${method ?? "(missing)"} requests are not allowed in read-only mode`);
          }
        }
      }
    }
  }
  if (name === "awk") {
    const text = args.join(" ");
    if (
      /\bsystem\s*\(/u.test(text) ||
      /\bgetline\b/u.test(text) ||
      /ENVIRON/u.test(text) ||
      text.includes("|")
    ) {
      return deny("awk system(), getline, ENVIRON, and pipes are not allowed in read-only mode");
    }
  }
  return ALLOWED;
}

function evaluateStandardCommand(command: string): PolicyDecision {
  const destructiveRm = checkRecursiveRm(command);
  if (!destructiveRm.allowed) return destructiveRm;
  for (const rule of STANDARD_BLOCKED) {
    if (rule.pattern.test(command)) return deny(`standard mode blocks ${rule.reason}`);
  }
  if (PRIVATE_KEY_PATH.test(command)) return deny("standard mode blocks reading SSH private keys");
  if (SHADOW_PATH.test(command)) return deny("standard mode blocks reading /etc/shadow");
  return ALLOWED;
}

function checkRecursiveRm(command: string): PolicyDecision {
  const rmPattern = /(?:^|[\s;&|(])(?:sudo\s+)?rm\s+([^;&|\n]*)/gu;
  let match = rmPattern.exec(command);
  while (match !== null) {
    const tokens = tokenize(match[1] ?? "");
    if (tokens !== undefined) {
      let recursive = false;
      const targets: string[] = [];
      for (const token of tokens) {
        if (token === "--recursive") {
          recursive = true;
        } else if (token.startsWith("--")) {
          continue;
        } else if (token.startsWith("-") && token.length > 1) {
          const flags = token.slice(1);
          if (flags.includes("r") || flags.includes("R")) recursive = true;
        } else {
          targets.push(token);
        }
      }
      if (recursive) {
        for (const target of targets) {
          if (isCriticalDeleteTarget(target)) {
            return deny(`recursive delete of "${target}" is blocked in standard mode`);
          }
        }
      }
    }
    match = rmPattern.exec(command);
  }
  return ALLOWED;
}

function isCriticalDeleteTarget(target: string): boolean {
  const normalized = target.replace(/\/\*$/u, "/").replace(/\/+$/u, "").replace(/^~$/u, "~");
  const candidate = normalized === "" ? "/" : normalized;
  if (candidate === "/" || candidate === "~") return true;
  if (candidate.startsWith("~/")) return true;
  for (const root of CRITICAL_DELETE_ROOTS) {
    if (root === "/" || root === "~") continue;
    if (candidate === root) return true;
    if (candidate.startsWith(`${root}/`)) return true;
  }
  return false;
}

function normalizeRemotePath(remotePath: string): string {
  const normalized = NodePath.posix.normalize(remotePath);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}

function resolveRemotePath(remotePath: string, cwd?: string): string {
  const normalized = normalizeRemotePath(remotePath);
  if (normalized.startsWith("~")) return normalized;
  const base = cwd === undefined ? "/" : NodePath.posix.resolve("/", cwd);
  return NodePath.posix.resolve(base, normalized);
}

function isSensitiveRemotePath(remotePath: string, cwd?: string): boolean {
  const resolved = resolveRemotePath(remotePath, cwd);
  return (
    SHADOW_PATH.test(` ${resolved}`) ||
    PRIVATE_KEY_PATH.test(` ${resolved}`) ||
    SSH_IDENTITY_PATH.test(resolved)
  );
}

function skipAssignments(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  let index = 0;
  while (index < tokens.length && ASSIGNMENT.test(tokens[index] ?? "")) index++;
  return tokens.slice(index);
}

function splitSegments(command: string): { segments: string[] } | { error: string } {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let index = 0; index < command.length; index++) {
    const character = command[index] ?? "";
    if (quote !== null) {
      current += character;
      if (character === quote) quote = null;
      else if (character === "\\" && quote === '"') {
        current += command[index + 1] ?? "";
        index++;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      current += character;
      continue;
    }
    if (character === "|") {
      if (command[index + 1] === "|") return { error: "'||' is not allowed in read-only mode" };
      segments.push(current);
      current = "";
      continue;
    }
    if (character === "&") {
      if (command[index + 1] === "&") {
        segments.push(current);
        current = "";
        index++;
        continue;
      }
      return { error: "background execution is not allowed in read-only mode" };
    }
    if (character === ";") return { error: "';' is not allowed in read-only mode" };
    current += character;
  }
  segments.push(current);
  return { segments };
}

export function tokenize(segment: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let started = false;
  for (let index = 0; index < segment.length; index++) {
    const character = segment[index] ?? "";
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      } else if (character === "\\" && quote === '"') {
        current += segment[index + 1] ?? "";
        index++;
      } else {
        current += character;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
      continue;
    }
    if (character === "\\") {
      current += segment[index + 1] ?? "";
      index++;
      started = true;
      continue;
    }
    if (/\s/u.test(character)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }
  if (quote !== null) return undefined;
  if (started) tokens.push(current);
  return tokens;
}
