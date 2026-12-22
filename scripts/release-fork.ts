// oxlint-disable effecttsgo/node-builtin-import -- standalone release wrapper orchestrates filesystem and child build processes.
// One command for this fork's release: npm package, Windows NSIS installer, macOS DMG.
//
//   node scripts/release-fork.ts plan
//   node scripts/release-fork.ts npm --package @you/t3code --dry-run
//   node scripts/release-fork.ts win --arch x64
//   node scripts/release-fork.ts mac --arch arm64 --signed
//   node scripts/release-fork.ts all --targets npm,win
//
// The wrapper only orchestrates existing scripts. npm publishing stays in
// scripts/publish-npm-fork.ts, and desktop packaging stays in
// scripts/build-desktop-artifact.ts; this file pins the release version,
// prepares native artifacts and the WSL runtime, and restores manifests when it
// is interrupted.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as Schema from "effect/Schema";

import { loadRepoEnv } from "./lib/public-config.ts";
import { DEFAULT_FORK_PACKAGE, forkRelease } from "./lib/fork-version.ts";
import { releasePackageFiles } from "./lib/tagged-source-version.ts";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const scriptPaths = {
  publishNpm: NodePath.join(repoRoot, "scripts/publish-npm-fork.ts"),
  updateVersions: NodePath.join(repoRoot, "scripts/update-release-package-versions.ts"),
  applyBrandAssets: NodePath.join(repoRoot, "scripts/apply-web-brand-assets.ts"),
  buildCliArchive: NodePath.join(repoRoot, "scripts/build-cli-archive.ts"),
  smokeCliArchive: NodePath.join(repoRoot, "scripts/smoke-cli-archive.ts"),
  buildDesktopArtifact: NodePath.join(repoRoot, "scripts/build-desktop-artifact.ts"),
  serverCli: NodePath.join(repoRoot, "apps/server/scripts/cli.ts"),
} as const;

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SUFFIX_PATTERN = /^[0-9A-Za-z-]+$/;

export class ReleaseForkError extends Schema.TaggedError<ReleaseForkError>()("ReleaseForkError", {
  message: Schema.String,
}) {}

const fail = (message: string): never => {
  throw new ReleaseForkError({ message });
};

const log = (message: string) => process.stdout.write(`[release-fork] ${message}\n`);
const warn = (message: string) => process.stderr.write(`[release-fork] ${message}\n`);

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
const hostPlatform = process.platform;
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
const hostArch = process.arch;
const isWindowsHost = hostPlatform === "win32";

export type ReleaseCommand = "version" | "bump" | "plan" | "npm" | "win" | "mac" | "all";
export type DesktopArch = "x64" | "arm64" | "universal";
export type ReleaseTarget = "npm" | "win" | "mac";
export type NpmAccess = "public" | "restricted";

export interface ReleaseForkOptions {
  readonly command: ReleaseCommand | undefined;
  readonly help: boolean;
  readonly dev: boolean;
  readonly version: string | undefined;
  readonly suffix: string;
  readonly packageName: string | undefined;
  readonly tag: string;
  readonly access: NpmAccess;
  readonly otp: string | undefined;
  readonly keepSourcemaps: boolean;
  readonly service: boolean;
  readonly noPublish: boolean;
  readonly arch: DesktopArch | undefined;
  readonly targets: ReadonlyArray<ReleaseTarget>;
  readonly targetsProvided: boolean;
  readonly outputDir: string;
  readonly wslRuntime: string | undefined;
  readonly signed: boolean;
  readonly enableUpdater: boolean;
  readonly noCloud: boolean;
  readonly skipBuild: boolean;
  readonly skipSmoke: boolean;
  readonly keepStage: boolean;
  readonly keepTemp: boolean;
  readonly allowDirtyManifests: boolean;
  readonly strictPlatform: boolean;
  readonly dryRun: boolean;
}

export type ForkPublicEnvSource = "env" | ".env" | ".env.example" | "disabled";

export interface ForkPublicBuildEnv {
  readonly env: Record<string, string | undefined>;
  readonly sources: Readonly<Record<string, ForkPublicEnvSource>>;
}

export interface ReleaseArtifact {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

const COMMANDS: ReadonlyArray<ReleaseCommand> = [
  "version",
  "bump",
  "plan",
  "npm",
  "win",
  "mac",
  "all",
];
const DESKTOP_ARCHES: ReadonlyArray<DesktopArch> = ["x64", "arm64", "universal"];
const RELEASE_TARGETS: ReadonlyArray<ReleaseTarget> = ["npm", "win", "mac"];

export const FORK_PUBLIC_ENV_KEYS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
] as const;

const PUBLIC_ENV_ALIASES: Readonly<Record<string, ReadonlyArray<string>>> = {
  T3CODE_CLERK_PUBLISHABLE_KEY: [
    "T3CODE_CLERK_PUBLISHABLE_KEY",
    "VITE_CLERK_PUBLISHABLE_KEY",
    "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
  ],
  T3CODE_CLERK_JWT_TEMPLATE: [
    "T3CODE_CLERK_JWT_TEMPLATE",
    "VITE_CLERK_JWT_TEMPLATE",
    "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
  ],
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: [
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
    "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
  ],
  T3CODE_RELAY_URL: ["T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL"],
};

const usage = `Release this fork from one command.

  node scripts/release-fork.ts <command> [options]

Commands:
  version  Show the configured release, next release and next local build.
  bump     Advance scripts/fork-version.json. Does not commit or publish.
  plan     Print version, package, public config sources, host tools and target readiness. Read-only.
  npm      Build, stage, pack and publish the npm package through publish-npm-fork.ts.
  win      Build the Windows NSIS installer. Linux cross-builds with cargo-xwin and a WSL runtime;
           Windows builds locally and needs an existing --wsl-runtime archive.
  mac      Build the macOS DMG. Requires macOS; other hosts print the command to run on a Mac.
  all      Build desktop targets before publishing npm. Default targets: npm,win,mac.

Options:
  --dev                    Allocate a local .dev.N build. Never publish or take over a service.
  --version <semver>       Assert the version selected by scripts/fork-version.json.
  --suffix <label>         Compatibility flag. Only proxy is accepted.
  --package <name>         npm package name passed to publish-npm-fork.ts.
  --tag <dist-tag>         npm dist-tag. Default: latest.
  --access <level>         public or restricted. Default: public.
  --otp <code>             One-time password for the npm publish.
  --keep-sourcemaps        Publish .map files in the npm package.
  --service                Install the published npm package and take over the boot service.
  --no-publish             Write an npm tarball to the output directory without publishing.
  --arch <arch>            Desktop arch: win x64/arm64 (default x64); mac arm64/x64/universal
                           (default arm64); all uses x64 unless set.
  --targets <csv>          Only for all: npm,win,mac. Duplicates are removed.
  --output-dir <path>      Desktop artifact output directory. Default: release.
  --wsl-runtime <path>     Reuse a Linux CLI tar.gz for Windows instead of rebuilding it.
  --signed                 Pass --signed to the desktop packager.
  --enable-updater         Keep T3CODE_DESKTOP_UPDATE_REPOSITORY and GITHUB_REPOSITORY for the
                           desktop build. Default: removed, so forks do not update from upstream.
  --no-cloud               Do not fill public T3 Connect keys from .env.example.
  --skip-build             Reuse outputs for a preview or development build only.
  --skip-smoke             Skip smoke-cli-archive.ts for a Linux cross-built WSL runtime.
  --keep-stage             Pass --keep-stage to build-desktop-artifact.ts.
  --keep-temp              Keep the temporary WSL runtime directory.
  --allow-dirty-manifests  Allow release package.json files with uncommitted changes.
  --strict-platform        In all, fail when this host cannot build a requested target.
  --dry-run                Print the commands; build nothing and write nothing. For npm this runs
                           the build and npm pack --dry-run but does not publish.
  --help                   Print this text.`;

const parseArch = (value: string | undefined): DesktopArch | undefined => {
  if (value === undefined) return undefined;
  if (!DESKTOP_ARCHES.includes(value as DesktopArch)) {
    fail(`--arch must be x64, arm64 or universal, got "${value}".`);
  }
  return value as DesktopArch;
};

const parseTargets = (value: string | undefined, command: ReleaseCommand | undefined) => {
  if (value === undefined) {
    return { targets: RELEASE_TARGETS, targetsProvided: false };
  }
  if (command !== "all") fail("--targets is only valid with the all command.");
  const targets: ReleaseTarget[] = [];
  for (const part of value.split(",")) {
    const target = part.trim();
    if (target === "") continue;
    if (!RELEASE_TARGETS.includes(target as ReleaseTarget)) {
      fail(`--targets contains "${target}"; expected npm, win or mac.`);
    }
    const typed = target as ReleaseTarget;
    if (!targets.includes(typed)) targets.push(typed);
  }
  if (targets.length === 0) fail("--targets needs at least one of npm, win or mac.");
  return { targets, targetsProvided: true };
};

export function parseReleaseForkArgs(argv: ReadonlyArray<string>): ReleaseForkOptions {
  const parsed = (() => {
    try {
      return NodeUtil.parseArgs({
        args: [...argv],
        allowPositionals: true,
        strict: true,
        options: {
          version: { type: "string" },
          dev: { type: "boolean", default: false },
          suffix: { type: "string", default: "proxy" },
          package: { type: "string" },
          tag: { type: "string" },
          access: { type: "string", default: "public" },
          otp: { type: "string" },
          "keep-sourcemaps": { type: "boolean", default: false },
          service: { type: "boolean", default: false },
          "no-publish": { type: "boolean", default: false },
          arch: { type: "string" },
          targets: { type: "string" },
          "output-dir": { type: "string", default: "release" },
          "wsl-runtime": { type: "string" },
          signed: { type: "boolean", default: false },
          "enable-updater": { type: "boolean", default: false },
          "no-cloud": { type: "boolean", default: false },
          "skip-build": { type: "boolean", default: false },
          "skip-smoke": { type: "boolean", default: false },
          "keep-stage": { type: "boolean", default: false },
          "keep-temp": { type: "boolean", default: false },
          "allow-dirty-manifests": { type: "boolean", default: false },
          "strict-platform": { type: "boolean", default: false },
          "dry-run": { type: "boolean", default: false },
          help: { type: "boolean", default: false },
        } as const,
      });
    } catch (error) {
      return fail(`${(error as Error).message}\n\n${usage}`);
    }
  })();

  const positionals = parsed.positionals;
  if (positionals.length > 1) {
    fail(`Expected one command, got ${positionals.length}: ${positionals.join(" ")}`);
  }
  const rawCommand = positionals[0];
  if (rawCommand !== undefined && !COMMANDS.includes(rawCommand as ReleaseCommand)) {
    fail(`Unknown command "${rawCommand}". Expected ${COMMANDS.join(", ")}.`);
  }
  const command = rawCommand as ReleaseCommand | undefined;
  if (!parsed.values.help && command === undefined) {
    fail(`Missing command.\n\n${usage}`);
  }

  const access =
    parsed.values.access === "public" || parsed.values.access === "restricted"
      ? parsed.values.access
      : fail(`--access must be public or restricted, got "${parsed.values.access}".`);
  const suffix = parsed.values.suffix.trim();
  if (suffix === "" || !SUFFIX_PATTERN.test(suffix)) {
    fail(`--suffix "${parsed.values.suffix}" is not a valid prerelease label.`);
  }
  const arch = parseArch(parsed.values.arch);
  if (arch === "universal" && command === "win") {
    fail("--arch universal is not supported for win; use x64 or arm64.");
  }
  const { targets, targetsProvided } = parseTargets(parsed.values.targets, command);
  if (arch === "universal" && command === "all" && targets.includes("win")) {
    fail("--arch universal cannot include win; pass --targets mac or use x64/arm64.");
  }
  const version = parsed.values.version?.trim();
  if (version !== undefined && version === "") fail("--version cannot be empty.");
  if (
    parsed.values.dev &&
    (parsed.values.service ||
      command === "bump" ||
      parsed.values.otp ||
      parsed.values.tag?.trim() === "latest")
  ) {
    fail("--dev cannot bump, publish to latest, or install a service.");
  }

  return {
    command,
    dev: parsed.values.dev,
    help: parsed.values.help,
    version: version === "" ? undefined : version,
    suffix,
    packageName: parsed.values.package?.trim() || undefined,
    tag: parsed.values.tag?.trim() || (parsed.values.dev ? "dev" : "latest"),
    access,
    otp: parsed.values.otp?.trim() || undefined,
    keepSourcemaps: parsed.values["keep-sourcemaps"],
    service: parsed.values.service,
    noPublish: parsed.values.dev || parsed.values["no-publish"],
    arch,
    targets,
    targetsProvided,
    outputDir: NodePath.resolve(parsed.values["output-dir"]),
    wslRuntime:
      parsed.values["wsl-runtime"] === undefined
        ? undefined
        : NodePath.resolve(parsed.values["wsl-runtime"]),
    signed: parsed.values.signed,
    enableUpdater: parsed.values["enable-updater"],
    noCloud: parsed.values["no-cloud"],
    skipBuild: parsed.values["skip-build"],
    skipSmoke: parsed.values["skip-smoke"],
    keepStage: parsed.values["keep-stage"],
    keepTemp: parsed.values["keep-temp"],
    allowDirtyManifests: parsed.values["allow-dirty-manifests"],
    strictPlatform: parsed.values["strict-platform"],
    dryRun: parsed.values["dry-run"],
  };
}

export function parseEnvFile(content: string): Record<string, string | undefined> {
  return NodeUtil.parseEnv(content);
}

const readEnvFile = (path: string): Record<string, string | undefined> =>
  NodeFS.existsSync(path) ? parseEnvFile(NodeFS.readFileSync(path, "utf8")) : {};

const hasNonEmpty = (
  source: Readonly<Record<string, string | undefined>>,
  names: ReadonlyArray<string>,
): boolean => names.some((name) => (source[name]?.trim() ?? "") !== "");

export function resolveForkPublicBuildEnv({
  repoRoot: root,
  baseEnv = process.env,
  noCloud,
}: {
  readonly repoRoot: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly noCloud: boolean;
}): ForkPublicBuildEnv {
  const rootEnv = readEnvFile(NodePath.join(root, ".env"));
  const localEnv = readEnvFile(NodePath.join(root, ".env.local"));
  const exampleEnv = noCloud ? {} : readEnvFile(NodePath.join(root, ".env.example"));
  const env: Record<string, string | undefined> = {
    ...loadRepoEnv({ baseEnv, repoRoot: root }),
  };
  const sources: Record<string, ForkPublicEnvSource> = {};

  for (const key of FORK_PUBLIC_ENV_KEYS) {
    const aliases = PUBLIC_ENV_ALIASES[key]!;
    if (!hasNonEmpty(env, aliases)) {
      const fallback = aliases
        .map((alias) => exampleEnv[alias]?.trim())
        .find((value) => value !== undefined && value !== "");
      if (fallback !== undefined) {
        for (const alias of aliases) env[alias] = fallback;
      }
    }
    sources[key] = hasNonEmpty(baseEnv, aliases)
      ? "env"
      : hasNonEmpty(rootEnv, aliases) || hasNonEmpty(localEnv, aliases)
        ? ".env"
        : hasNonEmpty(env, [key]) && hasNonEmpty(exampleEnv, aliases)
          ? ".env.example"
          : "disabled";
  }

  return { env, sources };
}

export function buildToolPathEnv(repoRoot: string, homeDir: string, basePath: string): string {
  const directories = [
    NodePath.join(repoRoot, "node_modules", ".bin"),
    NodePath.join(homeDir, ".cargo", "bin"),
    NodePath.join(homeDir, ".local", "bin"),
    ...basePath.split(NodePath.delimiter),
  ].filter((directory) => directory !== "");
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const directory of directories) {
    const normalized = NodePath.normalize(directory);
    const key = isWindowsHost ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(directory);
  }
  return unique.join(NodePath.delimiter);
}

export function desktopBuildEnv(
  publicEnv: Readonly<Record<string, string | undefined>>,
  enableUpdater: boolean,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...publicEnv,
    T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR: "true",
  };
  if (!enableUpdater) {
    delete env.T3CODE_DESKTOP_UPDATE_REPOSITORY;
    delete env.GITHUB_REPOSITORY;
  }
  return env;
}

export function formatMacUnavailableMessage(
  hostPlatform: string,
  version: string,
  arch: DesktopArch,
): string {
  return [
    `macOS DMG builds require macOS. This host is ${hostPlatform}.`,
    "The DMG needs hdiutil, the stageAppleSpeech helper script and apple-darwin native",
    "resource-monitor binaries, all produced by Xcode and macOS-only toolchains.",
    "",
    "Run this on a Mac with Xcode Command Line Tools installed:",
    "  xcode-select --install",
    `  node scripts/release-fork.ts mac --version ${version} --arch ${arch}`,
    `  node scripts/release-fork.ts mac --version ${version} --arch ${arch} --signed  # with Apple signing credentials`,
    "",
    "Use --dry-run on any host to print this plan without building.",
  ].join("\n");
}

const MANIFEST_SIGNAL_CODES: Readonly<Record<string, number>> = { SIGINT: 130, SIGTERM: 143 };

export function withManifestBackup<T>(
  repoRoot: string,
  files: ReadonlyArray<string>,
  allowDirty: boolean,
  fn: () => T,
): T {
  if (!allowDirty) {
    const insideWorkTree = NodeChildProcess.spawnSync(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const isGitRepo = insideWorkTree.status === 0 && insideWorkTree.stdout.trim() === "true";
    const diff = isGitRepo
      ? NodeChildProcess.spawnSync("git", ["diff", "--quiet", "HEAD", "--", ...files], {
          cwd: repoRoot,
          stdio: "ignore",
        })
      : undefined;
    if (diff?.status === 1) {
      const changed = NodeChildProcess.spawnSync(
        "git",
        ["diff", "--name-only", "HEAD", "--", ...files],
        { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).stdout;
      const dirty = changed.trim() === "" ? files.join(", ") : changed.trim();
      fail(
        `Release manifests have uncommitted changes: ${dirty}\n` +
          "Commit or stash them, or pass --allow-dirty-manifests to overwrite them for this run.",
      );
    }
  }

  const backups = files.map((file) => {
    const absolute = NodePath.resolve(repoRoot, file);
    return { absolute, original: NodeFS.readFileSync(absolute) };
  });
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    for (const backup of backups) {
      try {
        const current = NodeFS.readFileSync(backup.absolute);
        if (!current.equals(backup.original)) {
          NodeFS.writeFileSync(backup.absolute, backup.original);
        }
      } catch {
        // Best effort: a signal can arrive while the file is being replaced.
      }
    }
  };
  const signalHandlers = new Map<string, () => void>();
  for (const [signal, code] of Object.entries(MANIFEST_SIGNAL_CODES)) {
    const handler = () => {
      restore();
      process.exit(code);
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  try {
    return fn();
  } finally {
    for (const [signal, handler] of signalHandlers) {
      process.off(signal, handler);
    }
    restore();
  }
}

const ARTIFACT_EXTENSIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  win: [".exe", ".blockmap", ".7z", ".yml"],
  mac: [".dmg", ".zip", ".blockmap", ".yml"],
  linux: [".AppImage", ".deb", ".blockmap", ".yml"],
};

export function resolveArtifactPaths(
  outputDir: string,
  platform: string,
  version: string,
  arch?: DesktopArch,
): ReadonlyArray<ReleaseArtifact> {
  const hashFileSha256 = (filePath: string): { bytes: number; sha256: string } => {
    const fd = NodeFS.openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const hash = NodeCrypto.createHash("sha256");
    let bytes = 0;
    try {
      for (;;) {
        const bytesRead = NodeFS.readSync(fd, buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
        bytes += bytesRead;
      }
    } finally {
      NodeFS.closeSync(fd);
    }
    return { bytes, sha256: hash.digest("hex") };
  };
  if (!NodeFS.existsSync(outputDir)) return [];
  const extensions = ARTIFACT_EXTENSIONS[platform] ?? [];
  return NodeFS.readdirSync(outputDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => {
      const lower = name.toLowerCase();
      if (!extensions.some((extension) => lower.endsWith(extension.toLowerCase()))) return false;
      if (lower.startsWith("latest") && lower.endsWith(".yml")) {
        const metadata = NodeFS.readFileSync(NodePath.join(outputDir, name), "utf8");
        return /^version:\s*['"]?([^'"\s]+)/m.exec(metadata)?.[1] === version;
      }
      if (!name.includes(`-${version}-`)) return false;
      return arch === undefined || name.includes(`-${arch}.`) || name.includes(`-${arch}-`);
    })
    .sort()
    .map((name) => {
      const path = NodePath.join(outputDir, name);
      return { path, ...hashFileSha256(path) };
    });
}

const toolPath = buildToolPathEnv(repoRoot, NodeOS.homedir(), process.env.PATH ?? "");
const toolPathEnv = { ...process.env, PATH: toolPath };

const capture = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string | undefined> } = {},
): string | undefined => {
  try {
    return NodeChildProcess.execFileSync(command, [...args], {
      cwd: options.cwd ?? repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...toolPathEnv, ...options.env },
      shell: isWindowsHost,
      timeout: 15_000,
    }).trim();
  } catch {
    return undefined;
  }
};

const formatCommand = (command: string, args: ReadonlyArray<string>): string =>
  [command, ...args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))].join(" ");

const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly dryRun?: boolean;
  } = {},
): number => {
  log(`$ ${formatCommand(command, args)}`);
  if (options.dryRun) return 0;
  const result = NodeChildProcess.spawnSync(command, [...args], {
    cwd: options.cwd ?? repoRoot,
    env: { ...toolPathEnv, ...options.env },
    stdio: "inherit",
    shell: isWindowsHost,
  });
  if (result.error !== undefined) fail(`${command} could not start: ${result.error.message}`);
  if (result.status === null) fail(`${command} was terminated by a signal.`);
  if (result.status !== 0) {
    return fail(`${formatCommand(command, args)} exited with code ${result.status}`);
  }
  return result.status;
};

const probeTool = (
  name: string,
  args: ReadonlyArray<string> = ["--version"],
  env: Record<string, string | undefined> = toolPathEnv,
): boolean => {
  const result = NodeChildProcess.spawnSync(name, [...args], {
    env: { ...toolPathEnv, ...env },
    stdio: "ignore",
    shell: isWindowsHost,
    timeout: 10_000,
  });
  return result.status === 0;
};

export function parseRustcHost(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const match = /^host:\s*(\S+)\s*$/u.exec(line.trim());
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

const installedRustTargets = (
  env: Record<string, string | undefined> = toolPathEnv,
): Set<string> => {
  const rustupOutput = capture("rustup", ["target", "list", "--installed"], { env });
  const targets = new Set(
    (rustupOutput ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  );
  if (targets.size > 0) return targets;
  const rustcOutput = capture("rustc", ["--version", "--verbose"], { env });
  const host = parseRustcHost(rustcOutput ?? "");
  if (host !== undefined) targets.add(host);
  return targets;
};

const libatomicPath = (arch: DesktopArch): string | undefined => {
  const triple =
    arch === "arm64" ? "aarch64-linux-gnu" : arch === "x64" ? "x86_64-linux-gnu" : undefined;
  const candidates = [
    ...(triple === undefined ? [] : [`/usr/lib/${triple}/libatomic.so.1`]),
    "/usr/lib64/libatomic.so.1",
    "/usr/lib/libatomic.so.1",
  ];
  const found = candidates.find((path) => NodeFS.existsSync(path));
  if (found !== undefined) return found;
  const ldconfig = capture("ldconfig", ["-p"]) ?? capture("/sbin/ldconfig", ["-p"]);
  if (ldconfig?.includes("libatomic.so.1")) return "ldconfig:libatomic.so.1";
  return undefined;
};

const hostPlatformName = (): "linux" | "mac" | "win" =>
  hostPlatform === "darwin" ? "mac" : hostPlatform === "win32" ? "win" : "linux";

const resolveArch = (options: ReleaseForkOptions, target: "win" | "mac"): DesktopArch =>
  options.arch ?? (target === "mac" ? "arm64" : "x64");

const resolvePackageName = (explicit: string | undefined): string => {
  const requested = explicit?.trim() || process.env.T3CODE_FORK_PACKAGE?.trim();
  if (requested !== undefined && requested !== "") {
    if (!PACKAGE_NAME_PATTERN.test(requested)) {
      fail(`--package "${requested}" is not a valid npm name.`);
    }
    if (requested === "t3") {
      fail("The unscoped name t3 belongs to upstream; use @your-npm-user/t3code.");
    }
    return requested;
  }
  return DEFAULT_FORK_PACKAGE;
};

const winRustTarget = (arch: DesktopArch): string =>
  arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";

const linuxRustTarget = (arch: DesktopArch): string =>
  arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";

const macRustTargets = (arch: DesktopArch): ReadonlyArray<string> =>
  arch === "universal"
    ? ["aarch64-apple-darwin", "x86_64-apple-darwin"]
    : [arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"];

const cliArchivePath = (outputDir: string, version: string, arch: DesktopArch): string =>
  NodePath.join(outputDir, `t3-${version}-linux-${arch}.tar.gz`);

const formatArtifact = (artifact: ReleaseArtifact): string =>
  `${artifact.path}  ${artifact.bytes} bytes  sha256=${artifact.sha256}`;

const printArtifacts = (
  outputDir: string,
  platform: "win" | "mac",
  version: string,
  arch: DesktopArch,
) => {
  const artifacts = resolveArtifactPaths(outputDir, platform, version, arch);
  if (!artifacts.some((artifact) => artifact.path.endsWith(platform === "win" ? ".exe" : ".dmg"))) {
    fail(`No ${platform} installer found in ${outputDir} for ${version} (${arch}).`);
  }
  for (const artifact of artifacts) log(formatArtifact(artifact));
};

const TOOL_COMMANDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  npm: ["--version"],
  pnpm: ["--version"],
  vp: ["--version"],
  cargo: ["--version"],
  rustup: ["--version"],
  "cargo-xwin": ["--version"],
  "lld-link": ["--version"],
  patchelf: ["--version"],
  clang: ["--version"],
  make: ["--version"],
  lipo: ["-version"],
  xcodebuild: ["-version"],
  hdiutil: ["help"],
};

const planTools = (names: ReadonlyArray<string>): ReadonlyArray<{ name: string; ok: boolean }> =>
  names.map((name) => ({ name, ok: probeTool(name, TOOL_COMMANDS[name] ?? ["--version"]) }));

const runPlan = (
  options: ReleaseForkOptions,
  version: string,
  publicConfig: ForkPublicBuildEnv,
): number => {
  const arch = options.arch ?? "x64";
  const packageName = resolvePackageName(options.packageName);
  const platform = hostPlatformName();
  const tools = planTools([
    "npm",
    "pnpm",
    "vp",
    "cargo",
    "rustup",
    "cargo-xwin",
    "lld-link",
    "patchelf",
  ]);
  const macTools = platform === "mac" ? planTools(["xcodebuild", "hdiutil", "clang", "lipo"]) : [];
  const targets = installedRustTargets();
  const atomic = platform === "linux" ? libatomicPath(arch) : undefined;
  const toolOk = (name: string) => tools.find((tool) => tool.name === name)?.ok ?? false;
  const windowsMissing =
    platform === "linux"
      ? [
          ...["cargo", "cargo-xwin", "lld-link", "patchelf"].filter((tool) => !toolOk(tool)),
          ...[winRustTarget(arch), linuxRustTarget(arch)].filter((target) => !targets.has(target)),
          ...(atomic === undefined ? ["libatomic.so.1"] : []),
        ]
      : platform === "win"
        ? [
            ...(toolOk("cargo") ? [] : ["cargo"]),
            ...(targets.has(winRustTarget(arch)) ? [] : [winRustTarget(arch)]),
          ]
        : [];

  log("Release readiness");
  log(`  version: ${version}`);
  log(`  package: ${packageName}`);
  log(`  host: ${platform}-${hostArch}, node ${process.version}`);
  log(`  output: ${options.outputDir}`);
  log(
    `  public config: ${FORK_PUBLIC_ENV_KEYS.map((key) => `${key}=${publicConfig.sources[key]}`).join(", ")}`,
  );
  for (const tool of [...tools, ...macTools]) {
    log(`  tool ${tool.name}: ${tool.ok ? "ok" : "missing"}`);
  }
  log(`  rust targets: ${targets.size === 0 ? "none" : [...targets].sort().join(", ")}`);
  log(`  libatomic.so.1: ${platform === "linux" ? (atomic ?? "missing") : "n/a"}`);
  const windowsStatus =
    platform === "mac"
      ? "not buildable on mac"
      : windowsMissing.length === 0
        ? "ready"
        : `missing ${windowsMissing.join(", ")}`;
  log(`  windows installer: ${windowsStatus}`);
  if (platform === "mac") {
    const macArch = options.arch ?? "arm64";
    const macMissing = [
      ...macTools.filter((tool) => !tool.ok).map((tool) => tool.name),
      ...macRustTargets(macArch).filter((target) => !targets.has(target)),
    ];
    log(`  macOS DMG: ${macMissing.length === 0 ? "ready" : `missing ${macMissing.join(", ")}`}`);
  } else {
    log(`  macOS DMG: not buildable on ${platform}`);
    log(
      formatMacUnavailableMessage(platform, version, options.arch ?? "arm64")
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    );
  }
  log("Read-only plan complete. Nothing was written.");
  return 0;
};

const npmArgs = (options: ReleaseForkOptions): ReadonlyArray<string> => {
  const args = [scriptPaths.publishNpm];
  if (options.version !== undefined) args.push("--version", options.version);
  if (options.dev) args.push("--dev");
  args.push("--suffix", options.suffix, "--tag", options.tag, "--access", options.access);
  if (options.packageName !== undefined) args.push("--package", options.packageName);
  if (options.keepSourcemaps) args.push("--keep-sourcemaps");
  if (options.service) args.push("--service");
  if (options.noPublish) args.push("--no-publish");
  if (options.skipBuild) args.push("--skip-build");
  if (options.dryRun) args.push("--dry-run");
  return args;
};

const runNpm = (options: ReleaseForkOptions, publicConfig: ForkPublicBuildEnv): number => {
  const args = npmArgs(options);
  log(`$ ${formatCommand("node", args)}`);
  const result = NodeChildProcess.spawnSync("node", [...args], {
    cwd: repoRoot,
    env: {
      ...publicConfig.env,
      PATH: toolPath,
      T3CODE_FORK_OUTPUT_DIR: options.outputDir,
      T3CODE_FORK_DEV_RESERVATION: options.dev && !options.dryRun ? options.version : undefined,
      ...(options.otp ? { npm_config_otp: options.otp } : {}),
    },
    stdio: "inherit",
    shell: false,
  });
  if (result.error !== undefined) fail(`node could not start: ${result.error.message}`);
  if (result.status === null) return fail("publish-npm-fork.ts was terminated by a signal.");
  return result.status;
};

const CROSS_BUILD_HINTS: Readonly<Record<string, string>> = {
  cargo: "Install Rust with https://rustup.rs",
  rustup: "Install Rust with https://rustup.rs",
  "cargo-xwin": "cargo install cargo-xwin --locked",
  "lld-link": "cargo install cargo-xwin --locked (or install the lld package)",
  patchelf: "sudo apt-get install -y patchelf",
  "libatomic.so.1": "sudo apt-get install -y libatomic1",
  "x86_64-pc-windows-msvc": "rustup target add x86_64-pc-windows-msvc",
  "aarch64-pc-windows-msvc": "rustup target add aarch64-pc-windows-msvc",
  "x86_64-unknown-linux-gnu": "rustup target add x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu": "rustup target add aarch64-unknown-linux-gnu",
  "aarch64-apple-darwin": "rustup target add aarch64-apple-darwin",
  "x86_64-apple-darwin": "rustup target add x86_64-apple-darwin",
};

const formatMissingPrerequisites = (
  label: string,
  platform: string,
  missing: ReadonlyArray<string>,
): string =>
  `Missing ${label} prerequisites on ${platform}:\n` +
  missing
    .map((item) => `  - ${item}: ${CROSS_BUILD_HINTS[item] ?? "install it and retry"}`)
    .join("\n");

const windowsCrossMissing = (arch: DesktopArch): ReadonlyArray<string> => {
  const targets = installedRustTargets();
  return [
    ...["cargo", "cargo-xwin", "lld-link", "patchelf"].filter((tool) => !probeTool(tool)),
    ...(libatomicPath(arch) === undefined ? ["libatomic.so.1"] : []),
    ...[winRustTarget(arch), linuxRustTarget(arch)].filter((target) => !targets.has(target)),
  ];
};

const buildWindowsOnLinux = (
  options: ReleaseForkOptions,
  version: string,
  publicConfig: ForkPublicBuildEnv,
): number => {
  const arch = resolveArch(options, "win");
  const missing = windowsCrossMissing(arch);
  if (missing.length > 0) {
    const message = formatMissingPrerequisites("Windows cross-build", "linux", missing);
    if (options.dryRun) warn(message);
    else fail(message);
  }
  if (
    options.wslRuntime === undefined &&
    arch !== hostArch &&
    !options.skipBuild &&
    !options.dryRun
  ) {
    fail(
      `The Linux WSL runtime must be built on a ${arch} host. Pass --wsl-runtime, or run this on ${arch}.`,
    );
  }

  const desktopEnv = desktopBuildEnv(
    { ...publicConfig.env, APP_VERSION: version, PATH: toolPath },
    options.enableUpdater,
  );
  const tempRoot = options.dryRun
    ? NodePath.join(NodeOS.tmpdir(), `t3code-fork-win-${version}-${arch}`)
    : NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-fork-win-"));
  const wslRuntimeDir = NodePath.join(tempRoot, "wsl-runtime");
  const resourceMonitorDir = NodePath.join(tempRoot, "wsl-rm");
  const resourceMonitorTarget = NodePath.join(resourceMonitorDir, `linux-${arch}`);
  let wslRuntime = options.wslRuntime;

  try {
    if (!options.skipBuild) {
      run(
        "cargo",
        [
          "xwin",
          "build",
          "--locked",
          "--release",
          "--manifest-path",
          "native/resource-monitor/Cargo.toml",
          "--target",
          winRustTarget(arch),
        ],
        { env: desktopEnv, dryRun: options.dryRun },
      );
      if (wslRuntime === undefined) {
        run(
          "cargo",
          [
            "build",
            "--locked",
            "--release",
            "--manifest-path",
            "native/resource-monitor/Cargo.toml",
            "--target",
            linuxRustTarget(arch),
          ],
          { env: desktopEnv, dryRun: options.dryRun },
        );
      }
      withManifestBackup(repoRoot, releasePackageFiles, options.allowDirtyManifests, () => {
        run("node", [scriptPaths.updateVersions, version], {
          env: desktopEnv,
          dryRun: options.dryRun,
        });
        run("vp", ["run", "build:desktop:bundle"], { env: desktopEnv, dryRun: options.dryRun });
        run("node", [scriptPaths.applyBrandAssets, "production", "apps/server/dist/client"], {
          env: desktopEnv,
          dryRun: options.dryRun,
        });
        if (wslRuntime === undefined) {
          run("node", [scriptPaths.serverCli, "build-exe", "--verbose"], {
            env: desktopEnv,
            dryRun: options.dryRun,
          });
          log(
            `$ cp native/resource-monitor/target/${linuxRustTarget(arch)}/release/t3-resource-monitor ${NodePath.join(
              resourceMonitorTarget,
              "t3-resource-monitor",
            )}`,
          );
          if (!options.dryRun) {
            NodeFS.mkdirSync(resourceMonitorTarget, { recursive: true });
            NodeFS.copyFileSync(
              NodePath.join(
                repoRoot,
                "native/resource-monitor/target",
                linuxRustTarget(arch),
                "release/t3-resource-monitor",
              ),
              NodePath.join(resourceMonitorTarget, "t3-resource-monitor"),
            );
          }
          run(
            "node",
            [
              scriptPaths.buildCliArchive,
              "--platform",
              "linux",
              "--arch",
              arch,
              "--version",
              version,
              "--resource-monitor-dir",
              resourceMonitorDir,
              "--output-dir",
              wslRuntimeDir,
            ],
            { env: desktopEnv, dryRun: options.dryRun },
          );
          wslRuntime = cliArchivePath(wslRuntimeDir, version, arch);
          if (!options.skipSmoke) {
            run(
              "node",
              [scriptPaths.smokeCliArchive, "--archive", wslRuntime, "--expect-version", version],
              { env: desktopEnv, dryRun: options.dryRun },
            );
          }
        }
      });
    } else if (wslRuntime === undefined && !options.dryRun) {
      fail("--skip-build for win needs --wsl-runtime; pass the Linux CLI tar.gz to embed.");
    }

    const artifactArgs = [
      scriptPaths.buildDesktopArtifact,
      "--platform",
      "win",
      "--target",
      "nsis",
      "--arch",
      arch,
      "--build-version",
      version,
      "--wsl-runtime",
      wslRuntime ?? cliArchivePath(wslRuntimeDir, version, arch),
      "--output-dir",
      options.outputDir,
      "--skip-build",
      "--verbose",
    ];
    if (options.signed) artifactArgs.push("--signed");
    if (options.keepStage) artifactArgs.push("--keep-stage");
    run("node", artifactArgs, { env: desktopEnv, dryRun: options.dryRun });
    if (!options.dryRun) printArtifacts(options.outputDir, "win", version, arch);
    else log("Dry run complete. No files were written.");
    return 0;
  } finally {
    if (!options.keepTemp && !options.dryRun) {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
};

const buildWindowsLocally = (
  options: ReleaseForkOptions,
  version: string,
  publicConfig: ForkPublicBuildEnv,
): number => {
  const arch = resolveArch(options, "win");
  if (options.wslRuntime === undefined && !options.dryRun) {
    fail(
      "Windows packaging needs --wsl-runtime <t3-<version>-linux-<arch>.tar.gz> built on Linux. " +
        "Pass the archive path or use the linux host for a full cross-build.",
    );
  }
  const desktopEnv = desktopBuildEnv(
    { ...publicConfig.env, APP_VERSION: version, PATH: toolPath },
    options.enableUpdater,
  );
  if (!options.skipBuild) {
    run(
      "cargo",
      [
        "build",
        "--locked",
        "--release",
        "--manifest-path",
        "native/resource-monitor/Cargo.toml",
        "--target",
        winRustTarget(arch),
      ],
      { env: desktopEnv, dryRun: options.dryRun },
    );
    withManifestBackup(repoRoot, releasePackageFiles, options.allowDirtyManifests, () => {
      run("node", [scriptPaths.updateVersions, version], {
        env: desktopEnv,
        dryRun: options.dryRun,
      });
      run("vp", ["run", "build:desktop:bundle"], { env: desktopEnv, dryRun: options.dryRun });
      run("node", [scriptPaths.applyBrandAssets, "production", "apps/server/dist/client"], {
        env: desktopEnv,
        dryRun: options.dryRun,
      });
    });
  }

  const artifactArgs = [
    scriptPaths.buildDesktopArtifact,
    "--platform",
    "win",
    "--target",
    "nsis",
    "--arch",
    arch,
    "--build-version",
    version,
    "--wsl-runtime",
    options.wslRuntime ?? NodePath.join(options.outputDir, "wsl-runtime.tar.gz"),
    "--output-dir",
    options.outputDir,
    "--skip-build",
    "--verbose",
  ];
  if (options.signed) artifactArgs.push("--signed");
  if (options.keepStage) artifactArgs.push("--keep-stage");
  run("node", artifactArgs, { env: desktopEnv, dryRun: options.dryRun });
  if (!options.dryRun) printArtifacts(options.outputDir, "win", version, arch);
  else log("Dry run complete. No files were written.");
  return 0;
};

const runWin = (
  options: ReleaseForkOptions,
  version: string,
  publicConfig: ForkPublicBuildEnv,
): number => {
  const platform = hostPlatformName();
  if (platform === "linux") return buildWindowsOnLinux(options, version, publicConfig);
  if (platform === "win") return buildWindowsLocally(options, version, publicConfig);
  return fail(
    `Windows installers build on Linux (cargo-xwin plus a WSL runtime) or Windows. This host is ${platform}.`,
  );
};

const runMac = (
  options: ReleaseForkOptions,
  version: string,
  publicConfig: ForkPublicBuildEnv,
): number => {
  const arch = resolveArch(options, "mac");
  if (hostPlatform !== "darwin") {
    const message = formatMacUnavailableMessage(hostPlatform, version, arch);
    if (options.dryRun) {
      log(message);
      return 0;
    }
    warn(message);
    return 1;
  }

  const missing = ["cargo", "hdiutil"].filter((tool) => !probeTool(tool, TOOL_COMMANDS[tool]));
  const targets = installedRustTargets();
  const missingTargets = macRustTargets(arch).filter((target) => !targets.has(target));
  if (missing.length > 0 || missingTargets.length > 0) {
    const message = formatMissingPrerequisites("macOS", "mac", [...missing, ...missingTargets]);
    if (options.dryRun) warn(message);
    else fail(message);
  }

  const desktopEnv = desktopBuildEnv(
    { ...publicConfig.env, APP_VERSION: version, PATH: toolPath },
    options.enableUpdater,
  );
  if (!options.skipBuild) {
    for (const target of macRustTargets(arch)) {
      run(
        "cargo",
        [
          "build",
          "--locked",
          "--release",
          "--manifest-path",
          "native/resource-monitor/Cargo.toml",
          "--target",
          target,
        ],
        { env: desktopEnv, dryRun: options.dryRun },
      );
    }
    withManifestBackup(repoRoot, releasePackageFiles, options.allowDirtyManifests, () => {
      run("node", [scriptPaths.updateVersions, version], {
        env: desktopEnv,
        dryRun: options.dryRun,
      });
      run("vp", ["run", "build:desktop:bundle"], { env: desktopEnv, dryRun: options.dryRun });
      run("node", [scriptPaths.applyBrandAssets, "production", "apps/server/dist/client"], {
        env: desktopEnv,
        dryRun: options.dryRun,
      });
    });
  }

  const artifactArgs = [
    scriptPaths.buildDesktopArtifact,
    "--platform",
    "mac",
    "--target",
    "dmg",
    "--arch",
    arch,
    "--build-version",
    version,
    "--output-dir",
    options.outputDir,
    "--skip-build",
    "--verbose",
  ];
  if (options.signed) artifactArgs.push("--signed");
  if (options.keepStage) artifactArgs.push("--keep-stage");
  run("node", artifactArgs, { env: desktopEnv, dryRun: options.dryRun });
  if (!options.dryRun) printArtifacts(options.outputDir, "mac", version, arch);
  else log("Dry run complete. No files were written.");
  return 0;
};

const runAll = (
  options: ReleaseForkOptions,
  version: string,
  publicConfig: ForkPublicBuildEnv,
): number => {
  const platform = hostPlatformName();
  for (const target of options.targets) {
    if (target === "npm") continue;
    if (
      !options.dev &&
      !options.dryRun &&
      (capture("git", ["rev-parse", "HEAD"]) !== publicConfig.env.T3CODE_FORK_BUILD_HEAD ||
        capture("git", ["status", "--porcelain"]) !== "")
    )
      fail("Source changed during the release.");
    if (target === "win") {
      if (platform === "mac") {
        const message = "Windows installers need Linux or Windows; skipping win on mac.";
        if (options.strictPlatform || options.targetsProvided) fail(message);
        log(message);
        continue;
      }
      const code = runWin(options, version, publicConfig);
      if (code !== 0) return code;
      continue;
    }
    if (platform !== "mac") {
      const message = `macOS DMG needs macOS; skipping mac on ${platform}.`;
      if (options.strictPlatform || options.targetsProvided) {
        fail(
          `${message}\n\n${formatMacUnavailableMessage(platform, version, resolveArch(options, "mac"))}`,
        );
      }
      log(message);
      log(formatMacUnavailableMessage(platform, version, resolveArch(options, "mac")));
      continue;
    }
    const code = runMac(options, version, publicConfig);
    if (code !== 0) return code;
  }
  return options.targets.includes("npm") ? runNpm(options, publicConfig) : 0;
};

const main = (): number => {
  const options = parseReleaseForkArgs(process.argv.slice(2));
  if (options.help || options.command === undefined) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }

  const publicConfig = resolveForkPublicBuildEnv({
    repoRoot,
    baseEnv: process.env,
    noCloud: options.noCloud,
  });
  const release = forkRelease(repoRoot, { fs: NodeFS, path: NodePath, capture });
  const packageName = resolvePackageName(options.packageName);
  if (options.command === "version" || options.command === "bump") {
    if (options.version || options.suffix !== "proxy")
      fail("version and bump use scripts/fork-version.json.");
    log(`Upstream ${release.upstream} | current ${release.current} | next ${release.next}`);
    if (options.command === "bump") {
      release.bump(packageName, options.dryRun);
      log(
        options.dryRun
          ? "Preview only. No files changed."
          : `Commit scripts/fork-version.json and tag the release fork-v${release.next}.`,
      );
    } else if (release.current.startsWith(`${release.upstream}-`)) {
      log(
        `Next local build ${release.resolve({ dev: true, dryRun: true, explicit: undefined, envVersion: undefined, suffix: options.suffix })}`,
      );
    }
    return 0;
  }
  const preview = options.command === "plan" || options.dryRun;
  if (options.command === "all" && options.targetsProvided && !options.dryRun) {
    if (options.targets.includes("mac") && hostPlatformName() !== "mac")
      fail("An explicit mac target requires macOS.");
    if (options.targets.includes("win") && hostPlatformName() === "mac")
      fail("An explicit win target requires Linux or Windows.");
  }
  const version = release.resolve({
    dev: options.dev,
    dryRun: preview,
    explicit: options.version,
    envVersion: publicConfig.env.APP_VERSION?.trim(),
    suffix: options.suffix,
  });
  const pinned = { ...options, version, packageName };
  const buildConfig = {
    ...publicConfig,
    env: { ...publicConfig.env, T3CODE_FORK_BUILD_HEAD: release.head },
  };
  log(`Release ${version} (${options.command}) at ${release.head}`);
  if (!options.dev && !options.dryRun) {
    if (options.skipBuild || options.allowDirtyManifests)
      fail("Release builds must rebuild from a clean commit.");
    const wantsNpm =
      options.command === "npm" || (options.command === "all" && options.targets.includes("npm"));
    try {
      const published = release.preflight(packageName, wantsNpm && !options.noPublish, preview);
      log(`npm ${packageName}@${version}: ${published ? "already published" : "available"}`);
    } catch (error) {
      if (options.command !== "plan") throw error;
      runPlan(pinned, version, publicConfig);
      throw error;
    }
  }
  const build = () => {
    switch (options.command) {
      case "plan":
        return runPlan(pinned, version, publicConfig);
      case "npm":
        return runNpm(pinned, buildConfig);
      case "win":
        return runWin(pinned, version, publicConfig);
      case "mac":
        return runMac(pinned, version, publicConfig);
      case "all":
        return runAll(pinned, version, buildConfig);
      default:
        return fail("Unsupported build command.");
    }
  };
  const result = build();
  if (!preview && !options.dev) release.assertClean();
  return result;
};

if (import.meta.main) {
  try {
    const code = main();
    if (code !== 0) process.exitCode = code;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    process.stderr.write(`[release-fork] ${error.message}\n`);
    process.exitCode = 1;
  }
}
