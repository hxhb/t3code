import { compareSemverVersions } from "@t3tools/shared/semver";

export interface ForkVersion {
  readonly upstreamVersion: string;
  readonly releaseNumber: number;
  readonly prereleaseLabel: "proxy";
}

export const DEFAULT_FORK_PACKAGE = "@ahzknarf/t3code";
const initialRelease = "0.1.17-proxy.41";

const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const release = /^(\d+\.\d+\.\d+)-proxy\.([1-9]\d*)$/;

export function parseForkVersion(raw: string): ForkVersion {
  const value = JSON.parse(raw) as Partial<ForkVersion> | null;
  if (
    !value ||
    typeof value.upstreamVersion !== "string" ||
    !stable.test(value.upstreamVersion) ||
    value.prereleaseLabel !== "proxy" ||
    typeof value.releaseNumber !== "number" ||
    !Number.isSafeInteger(value.releaseNumber) ||
    value.releaseNumber < 1
  ) {
    throw new Error(
      "Invalid scripts/fork-version.json. Expected X.Y.Z, proxy and a positive release number.",
    );
  }
  return {
    upstreamVersion: value.upstreamVersion,
    releaseNumber: value.releaseNumber,
    prereleaseLabel: "proxy",
  };
}

export const formatForkVersion = (config: ForkVersion) =>
  `${config.upstreamVersion}-${config.prereleaseLabel}.${config.releaseNumber}`;

export function nextForkVersion(config: ForkVersion, upstream: string): ForkVersion {
  if (!stable.test(upstream) || compareSemverVersions(upstream, config.upstreamVersion) < 0) {
    throw new Error(`Invalid or older upstream baseline: ${upstream}`);
  }
  const releaseNumber = upstream === config.upstreamVersion ? config.releaseNumber + 1 : 1;
  if (!Number.isSafeInteger(releaseNumber)) throw new Error("Release number overflow.");
  return { ...config, upstreamVersion: upstream, releaseNumber };
}

export function resolveForkVersion(
  config: ForkVersion,
  input: {
    readonly upstream: string;
    readonly explicit: string | undefined;
    readonly envVersion: string | undefined;
    readonly dev: boolean;
    readonly devNumber: number;
    readonly suffix: string;
  },
) {
  if (!input.dev && input.upstream !== config.upstreamVersion)
    throw new Error("Upstream baseline changed. Run release-fork.ts bump.");
  if (input.suffix !== config.prereleaseLabel)
    throw new Error("Fork builds require --suffix proxy.");
  const base = formatForkVersion(
    input.upstream === config.upstreamVersion ? config : nextForkVersion(config, input.upstream),
  );
  const version = input.dev ? `${base}.dev.${input.devNumber}` : base;
  for (const requested of [input.explicit, input.envVersion]) {
    if (requested && requested !== version) {
      throw new Error(
        `Expected ${version}, got ${requested}. Use bump for the next release or --dev for a local build.`,
      );
    }
  }
  return version;
}

export function checkReleaseHistory(input: {
  readonly config: ForkVersion;
  readonly tags: ReadonlyMap<string, string>;
  readonly versions: readonly string[];
  readonly head: string;
  readonly publishNpm: boolean;
  readonly bump: boolean;
}) {
  const { config, tags, versions, head, publishNpm, bump } = input;
  const version = formatForkVersion(config);
  const target = tags.get(version);
  if (!bump && target !== undefined && target !== head)
    throw new Error(`fork-v${version} points to a different commit.`);
  if (publishNpm && versions.includes(version))
    throw new Error(`${version} already exists on npm.`);
  if (versions.includes(version) && !target)
    throw new Error(`Missing release tag for published ${version}.`);
  let previous = 0;
  for (const known of [...tags.keys(), ...versions]) {
    const match = release.exec(known);
    if (!match) continue;
    if (compareSemverVersions(known, version) > 0)
      throw new Error(`Cannot release below ${known}.`);
    if (match[1] === config.upstreamVersion && known !== version)
      previous = Math.max(previous, Number(match[2]));
  }
  if (bump && !target) throw new Error(`Finish ${version} before another bump.`);
  if (
    config.releaseNumber !== previous + 1 &&
    !(target && versions.includes(version) && version === initialRelease)
  ) {
    throw new Error(`Release number must be ${previous + 1}.`);
  }
}

export function parseForkTags(output: string) {
  const tags = new Map<string, string>();
  for (const line of output.split("\n")) {
    const match = /^([0-9a-f]+)\s+refs\/tags\/fork-v([^ ^]+?)(\^\{\})?$/.exec(line.trim());
    if (!match || !release.test(match[2]!)) continue;
    if (match[3] || !tags.has(match[2]!)) tags.set(match[2]!, match[1]!);
  }
  return tags;
}

export function forkRelease(
  root: string,
  tools: {
    readonly fs: typeof import("node:fs");
    readonly path: typeof import("node:path");
    readonly capture: (command: string, args: readonly string[]) => string | undefined;
  },
) {
  const { fs, path, capture } = tools;
  const file = path.join(root, "scripts", "fork-version.json");
  const config = parseForkVersion(fs.readFileSync(file, "utf8"));
  const current = formatForkVersion(config);
  const read = (command: string, args: string[]) => {
    const value = capture(command, args);
    if (value === undefined) throw new Error(`Cannot verify ${command} ${args.join(" ")}.`);
    return value;
  };
  const upstream = read("git", [
    "describe",
    "--tags",
    "--abbrev=0",
    "--match",
    "v[0-9]*",
    "--exclude",
    "*-*",
  ]).replace(/^v/, "");
  const next = nextForkVersion(config, upstream);
  const head = read("git", ["rev-parse", "HEAD"]);
  const assertClean = () => {
    if (read("git", ["status", "--porcelain", "--untracked-files=normal"]) !== "")
      throw new Error("Release builds require a clean worktree. Use --dev for local tests.");
    if (head !== read("git", ["rev-parse", "HEAD"]))
      throw new Error("HEAD changed during the build.");
  };
  const history = (name: string, publishNpm: boolean, bump: boolean) => {
    if (!/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(name))
      throw new Error("Expected a scoped npm package.");
    const tags = parseForkTags(read("git", ["ls-remote", "--tags", "origin", "refs/tags/fork-v*"]));
    const published: unknown = JSON.parse(
      read("npm", ["view", name, "versions", "--json", "--prefer-online", "--fetch-retries=0"]),
    );
    const versions = typeof published === "string" ? [published] : published;
    if (!Array.isArray(versions) || !versions.every((version) => typeof version === "string"))
      throw new Error("Invalid npm version history.");
    checkReleaseHistory({ config, tags, versions, head, publishNpm, bump });
    return { tags, versions };
  };
  const preflight = (name: string, publishNpm: boolean, preview = false) => {
    if (upstream !== config.upstreamVersion)
      throw new Error("Run bump for the new upstream baseline.");
    assertClean();
    const { tags, versions } = history(name, publishNpm, false);
    const tag = `fork-v${current}`;
    const local = capture("git", ["rev-list", "-1", `refs/tags/${tag}`]);
    if (local && local !== head) throw new Error(`Local ${tag} points to a different commit.`);
    if ((!preview || tags.has(current)) && (tags.get(current) !== head || local !== head)) {
      throw new Error(`Create and push ${tag} at ${head} before building a release.`);
    }
    if (versions.includes(current) && current !== initialRelease) {
      const source = read("npm", [
        "view",
        `${name}@${current}`,
        "t3code.sourceCommit",
        "--prefer-online",
        "--fetch-retries=0",
      ]);
      if (source !== head) throw new Error(`npm ${current} was built from a different commit.`);
    }
    assertClean();
    return versions.includes(current);
  };
  const bump = (name: string, dryRun: boolean) => {
    assertClean();
    history(name, false, true);
    if (dryRun) return;
    assertClean();
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx" });
    try {
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };
  const resolve = (options: {
    dev: boolean;
    dryRun: boolean;
    explicit: string | undefined;
    envVersion: string | undefined;
    suffix: string;
    reserved?: string | undefined;
  }) => {
    const dir = path.resolve(
      root,
      read("git", ["rev-parse", "--git-common-dir"]),
      "fork-dev",
      upstream === config.upstreamVersion ? current : formatForkVersion(next),
    );
    if (options.dev && options.reserved) {
      const devNumber = Number(options.reserved.split(".").at(-1));
      if (
        !Number.isSafeInteger(devNumber) ||
        devNumber < 1 ||
        options.reserved !== resolveForkVersion(config, { ...options, upstream, devNumber }) ||
        fs.readFileSync(path.join(dir, String(devNumber)), "utf8") !== head
      ) {
        throw new Error("Development build reservation does not match HEAD.");
      }
      return options.reserved;
    }
    const entries = options.dev && fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    let devNumber =
      entries.reduce(
        (max, entry) => (/^[1-9]\d*$/.test(entry) ? Math.max(max, Number(entry)) : max),
        0,
      ) + 1;
    if (!Number.isSafeInteger(devNumber)) throw new Error("Invalid local development counter.");
    for (;;) {
      const version = resolveForkVersion(config, { ...options, upstream, devNumber });
      if (!options.dev || options.dryRun) return version;
      fs.mkdirSync(dir, { recursive: true });
      try {
        fs.writeFileSync(path.join(dir, String(devNumber)), head, { flag: "wx" });
        return version;
      } catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST")
          throw error;
        devNumber++;
      }
    }
  };
  return {
    current,
    next: formatForkVersion(next),
    upstream,
    head,
    resolve,
    assertClean,
    preflight,
    bump,
  };
}
