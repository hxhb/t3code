// oxlint-disable effecttsgo/node-builtin-import -- Tests create temporary env files and manifests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { forkRelease, parseForkVersion } from "./lib/fork-version.ts";
import { stageFileFinder } from "./publish-npm-fork.ts";

import {
  buildToolPathEnv,
  desktopBuildEnv,
  formatMacUnavailableMessage,
  parseEnvFile,
  parseReleaseForkArgs,
  parseRustcHost,
  ReleaseForkError,
  resolveArtifactPaths,
  resolveForkPublicBuildEnv,
  withManifestBackup,
} from "./release-fork.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const makeTemporaryDirectory = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-release-fork-"));
  temporaryDirectories.push(directory);
  return directory;
};

it("packs the patched finder without bundling the build machine's native binaries", () => {
  const root = makeTemporaryDirectory();
  const server = NodePath.resolve(import.meta.dirname, "../apps/server");
  const dependencies = JSON.parse(
    NodeFS.readFileSync(NodePath.join(server, "package.json"), "utf8"),
  ).dependencies as Record<string, string>;
  expect(() => stageFileFinder(root, {})).toThrow(/fff-node/);
  const manifest = stageFileFinder(root, dependencies);
  expect(manifest.bundleDependencies).toEqual(["@ff-labs/fff-node"]);
  expect(manifest.optionalDependencies["@ff-labs/fff-bin-linux-x64-gnu"]).toBe(
    dependencies["@ff-labs/fff-node"],
  );
  expect(manifest.optionalDependencies["@ff-labs/fff-bin-win32-x64"]).toBe(
    dependencies["@ff-labs/fff-node"],
  );
  const dir = NodePath.join(root, "node_modules/@ff-labs/fff-node");
  const bundled = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "package.json"), "utf8"));
  expect(bundled.main).toBe("./dist/index.js");
  expect(bundled.dependencies).toBeUndefined();
  const adapter = NodeFS.readFileSync(NodePath.join(dir, "dist/index.js"), "utf8");
  expect(adapter).toContain("watchAsync");
  expect(adapter).toContain("mixedSearchAsync");
});

describe("parseReleaseForkArgs", () => {
  it("parses a command with defaults", () => {
    const options = parseReleaseForkArgs(["plan"]);

    expect(options.command).toBe("plan");
    expect(options.suffix).toBe("proxy");
    expect(options.tag).toBe("latest");
    expect(options.access).toBe("public");
    expect(options.targets).toEqual(["npm", "win", "mac"]);
    expect(options.targetsProvided).toBe(false);
    expect(options.outputDir).toBe(NodePath.resolve("release"));
    expect(options.enableUpdater).toBe(false);
    expect(options.dryRun).toBe(false);
  });

  it("rejects universal Windows builds", () => {
    expect(() => parseReleaseForkArgs(["win", "--arch", "universal"])).toThrow(ReleaseForkError);
    expect(() => parseReleaseForkArgs(["win", "--arch", "universal"])).toThrow(/universal/);
    expect(parseReleaseForkArgs(["mac", "--arch", "universal"]).arch).toBe("universal");
    expect(() => parseReleaseForkArgs(["all", "--arch", "universal"])).toThrow(
      /cannot include win/,
    );
    expect(parseReleaseForkArgs(["all", "--arch", "universal", "--targets", "mac"]).arch).toBe(
      "universal",
    );
  });

  it("deduplicates and validates all targets", () => {
    expect(parseReleaseForkArgs(["all", "--targets", "win,npm,win"]).targets).toEqual([
      "win",
      "npm",
    ]);
    expect(() => parseReleaseForkArgs(["all", "--targets", "linux"])).toThrow(/linux/);
    expect(() => parseReleaseForkArgs(["win", "--targets", "npm"])).toThrow(/only valid/);
    expect(() => parseReleaseForkArgs(["all", "--targets", " , "])).toThrow(/at least one/);
  });

  it("validates access and unknown options", () => {
    expect(() => parseReleaseForkArgs(["npm", "--access", "internal"])).toThrow(
      /public or restricted/,
    );
    expect(() => parseReleaseForkArgs(["plan", "--wat"])).toThrow(ReleaseForkError);
    expect(() => parseReleaseForkArgs(["deploy"])).toThrow(/Unknown command/);
  });

  it("requires a command unless help is requested", () => {
    expect(() => parseReleaseForkArgs([])).toThrow(/Missing command/);
    expect(parseReleaseForkArgs(["--help"]).help).toBe(true);
  });
});

describe("fork build modes", () => {
  it("reserves once per joint build, keeps previews read-only and refuses dirty releases", () => {
    const root = makeTemporaryDirectory();
    const file = NodePath.join(root, "scripts", "fork-version.json");
    NodeFS.mkdirSync(NodePath.dirname(file));
    const config = { upstreamVersion: "0.1.17", releaseNumber: 41, prereleaseLabel: "proxy" };
    const current = "0.1.17-proxy.41";
    NodeFS.writeFileSync(file, JSON.stringify(config));
    let dirty = false;
    let head = "bbbb";
    const capture = (command: string, args: readonly string[]) => {
      if (command === "npm") return JSON.stringify([current]);
      switch (args[0]) {
        case "describe":
          return "v0.1.17";
        case "rev-parse":
          return args[1] === "HEAD" ? head : ".git";
        case "status":
          return dirty ? " M src.ts" : "";
        case "ls-remote":
          return `bbbb\trefs/tags/fork-v${current}`;
        case "rev-list":
          return "bbbb";
        default:
          throw new Error("Unexpected Git operation");
      }
    };
    const release = forkRelease(root, { fs: NodeFS, path: NodePath, capture });
    const dev = {
      dev: true,
      dryRun: false,
      suffix: "proxy",
      explicit: undefined,
      envVersion: undefined,
    };
    expect(release.resolve({ ...dev, dryRun: true })).toBe(`${current}.dev.1`);
    const reserved = release.resolve(dev);
    expect(reserved).toBe(`${current}.dev.1`);
    expect(release.resolve({ ...dev, reserved, explicit: reserved })).toBe(reserved);
    expect(release.resolve(dev)).toBe(`${current}.dev.2`);
    expect(release.preflight("@test/t3code", false)).toBe(true);
    dirty = true;
    expect(() => release.preflight("@test/t3code", false)).toThrow(/clean/);
    dirty = false;
    head = "cccc";
    const candidate = forkRelease(root, { fs: NodeFS, path: NodePath, capture });
    expect(() => candidate.preflight("@test/t3code", false)).toThrow(/different/);
    candidate.bump("@test/t3code", true);
    expect(parseForkVersion(NodeFS.readFileSync(file, "utf8"))).toEqual(config);
    candidate.bump("@test/t3code", false);
    expect(parseForkVersion(NodeFS.readFileSync(file, "utf8")).releaseNumber).toBe(42);
  });
  it("keeps dev builds local across all platforms", () => {
    expect(parseReleaseForkArgs(["all", "--dev", "--targets", "npm,win"])).toMatchObject({
      dev: true,
      noPublish: true,
      tag: "dev",
    });
    expect(() => parseReleaseForkArgs(["npm", "--dev", "--tag", "latest"])).toThrow(/latest/);
    expect(() => parseReleaseForkArgs(["bump", "--dev"])).toThrow(/bump/);
    expect(() => parseReleaseForkArgs(["npm", "--dev", "--service"])).toThrow(/service/);
  });
});

describe("public build env", () => {
  const EXAMPLE_KEYS = [
    "T3CODE_CLERK_PUBLISHABLE_KEY",
    "T3CODE_CLERK_JWT_TEMPLATE",
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
    "T3CODE_RELAY_URL",
  ];

  const writeExample = (repoRoot: string) => {
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.example"),
      [
        "T3CODE_CLERK_PUBLISHABLE_KEY=pk_example",
        "T3CODE_CLERK_JWT_TEMPLATE=template_example",
        "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_example",
        "T3CODE_RELAY_URL=https://relay.example.test",
        "",
      ].join("\n"),
    );
  };

  it("parses dotenv content", () => {
    expect(parseEnvFile("# comment\nA=1\nB=two words\n")).toMatchObject({
      A: "1",
      B: "two words",
    });
  });

  it("falls back to .env.example and fills aliases", () => {
    const repoRoot = makeTemporaryDirectory();
    writeExample(repoRoot);

    const resolved = resolveForkPublicBuildEnv({ repoRoot, baseEnv: {}, noCloud: false });

    expect(resolved.env.T3CODE_RELAY_URL).toBe("https://relay.example.test");
    expect(resolved.env.VITE_T3CODE_RELAY_URL).toBe("https://relay.example.test");
    expect(resolved.env.VITE_CLERK_PUBLISHABLE_KEY).toBe("pk_example");
    for (const key of EXAMPLE_KEYS) expect(resolved.sources[key]).toBe(".env.example");
  });

  it("prefers process, then .env.local, then .env over .env.example", () => {
    const repoRoot = makeTemporaryDirectory();
    writeExample(repoRoot);
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\n",
    );

    const resolved = resolveForkPublicBuildEnv({
      repoRoot,
      baseEnv: { T3CODE_CLERK_JWT_TEMPLATE: "template_env" },
      noCloud: false,
    });

    expect(resolved.env.T3CODE_RELAY_URL).toBe("https://root.example.test");
    expect(resolved.env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID).toBe("oauth_local");
    expect(resolved.env.T3CODE_CLERK_JWT_TEMPLATE).toBe("template_env");
    expect(resolved.env.T3CODE_CLERK_PUBLISHABLE_KEY).toBe("pk_example");
    expect(resolved.sources.T3CODE_RELAY_URL).toBe(".env");
    expect(resolved.sources.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID).toBe(".env");
    expect(resolved.sources.T3CODE_CLERK_JWT_TEMPLATE).toBe("env");
    expect(resolved.sources.T3CODE_CLERK_PUBLISHABLE_KEY).toBe(".env.example");
  });

  it("does not inject .env.example with noCloud", () => {
    const repoRoot = makeTemporaryDirectory();
    writeExample(repoRoot);

    const resolved = resolveForkPublicBuildEnv({ repoRoot, baseEnv: {}, noCloud: true });

    expect(resolved.env.T3CODE_RELAY_URL).toBeUndefined();
    expect(resolved.env.VITE_T3CODE_RELAY_URL).toBeUndefined();
    for (const key of EXAMPLE_KEYS) expect(resolved.sources[key]).toBe("disabled");
  });
});

describe("buildToolPathEnv", () => {
  it("prepends the tool directories and removes duplicates", () => {
    const repoRoot = NodePath.join("/work", "t3code");
    const homeDir = NodePath.join("/home", "user");
    const basePath = [
      NodePath.join(repoRoot, "node_modules", ".bin"),
      "/usr/bin",
      NodePath.join(homeDir, ".local", "bin"),
    ].join(NodePath.delimiter);

    const result = buildToolPathEnv(repoRoot, homeDir, basePath);

    expect(result.split(NodePath.delimiter)).toEqual([
      NodePath.join(repoRoot, "node_modules", ".bin"),
      NodePath.join(homeDir, ".cargo", "bin"),
      NodePath.join(homeDir, ".local", "bin"),
      "/usr/bin",
    ]);
  });
});

describe("desktopBuildEnv", () => {
  it("removes upstream update targets by default", () => {
    const env = desktopBuildEnv(
      {
        APP_VERSION: "1.2.3-proxy.4",
        T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code",
        GITHUB_REPOSITORY: "pingdotgg/t3code",
      },
      false,
    );

    expect(env.APP_VERSION).toBe("1.2.3-proxy.4");
    expect(env.T3CODE_DESKTOP_UPDATE_REPOSITORY).toBeUndefined();
    expect(env.GITHUB_REPOSITORY).toBeUndefined();
    expect(env.T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR).toBe("true");
  });

  it("keeps update targets when the updater is enabled", () => {
    const env = desktopBuildEnv(
      {
        APP_VERSION: "1.2.3-proxy.4",
        T3CODE_DESKTOP_UPDATE_REPOSITORY: "you/t3code",
        GITHUB_REPOSITORY: "you/t3code",
      },
      true,
    );

    expect(env.T3CODE_DESKTOP_UPDATE_REPOSITORY).toBe("you/t3code");
    expect(env.GITHUB_REPOSITORY).toBe("you/t3code");
    expect(env.T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR).toBe("true");
  });
});

describe("withManifestBackup", () => {
  it("restores original bytes after success", () => {
    const repoRoot = makeTemporaryDirectory();
    const files = ["apps/server/package.json", "apps/desktop/package.json"];
    const originals = new Map<string, string>();
    for (const file of files) {
      const path = NodePath.join(repoRoot, file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      const content = `{ "${file}": true }\n`;
      NodeFS.writeFileSync(path, content);
      originals.set(file, content);
    }

    const result = withManifestBackup(repoRoot, files, false, () => {
      for (const file of files) {
        NodeFS.writeFileSync(NodePath.join(repoRoot, file), `{ "${file}": false }\n`);
      }
      return 42;
    });

    expect(result).toBe(42);
    for (const file of files) {
      expect(NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8")).toBe(originals.get(file));
    }
  });

  it("restores original bytes when the build throws", () => {
    const repoRoot = makeTemporaryDirectory();
    const files = ["packages/contracts/package.json"];
    const path = NodePath.join(repoRoot, files[0]!);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, "original\n");

    expect(() =>
      withManifestBackup(repoRoot, files, false, () => {
        NodeFS.writeFileSync(path, "modified\n");
        throw new Error("build failed");
      }),
    ).toThrow("build failed");

    expect(NodeFS.readFileSync(path, "utf8")).toBe("original\n");
  });
});

describe("formatMacUnavailableMessage", () => {
  it("names the macOS-only tooling and the command to run on a Mac", () => {
    const message = formatMacUnavailableMessage("linux", "0.1.17-proxy.2", "arm64");

    expect(message).toContain("hdiutil");
    expect(message).toContain("stageAppleSpeech");
    expect(message).toContain("apple-darwin");
    expect(message).toContain(
      "node scripts/release-fork.ts mac --version 0.1.17-proxy.2 --arch arm64",
    );
  });
});

describe("parseRustcHost", () => {
  it("reads the host triple from verbose rustc output", () => {
    const output = [
      "rustc 1.80.0 (051478957 2024-07-21)",
      "binary: rustc",
      "commit-hash: 051478957371ee0084a7c0913941d2a8c4757bb9",
      "commit-date: 2024-07-21",
      "host: aarch64-apple-darwin",
      "release: 1.80.0",
      "LLVM version: 18.1.7",
    ].join("\n");

    expect(parseRustcHost(output)).toBe("aarch64-apple-darwin");
  });

  it("tolerates CRLF endings and surrounding whitespace", () => {
    const output = "binary: rustc\r\n  host: x86_64-pc-windows-msvc  \r\nrelease: 1.80.0\r\n";

    expect(parseRustcHost(output)).toBe("x86_64-pc-windows-msvc");
  });

  it("returns undefined without a host line", () => {
    expect(parseRustcHost("rustc 1.80.0\nbinary: rustc\n")).toBeUndefined();
    expect(parseRustcHost("")).toBeUndefined();
  });
});

describe("resolveArtifactPaths", () => {
  it("hashes installer files for the version", () => {
    const outputDir = makeTemporaryDirectory();
    NodeFS.writeFileSync(NodePath.join(outputDir, "T3-Code-1.2.3-proxy.1-x64.exe"), "setup");
    NodeFS.writeFileSync(NodePath.join(outputDir, "T3-Code-1.2.3-proxy.10-x64.exe"), "wrong");
    NodeFS.writeFileSync(NodePath.join(outputDir, "T3-Code-1.2.3-proxy.1.dev.1-x64.exe"), "wrong");
    NodeFS.writeFileSync(NodePath.join(outputDir, "T3-Code-1.2.3-proxy.1-x64.exe.blockmap"), "map");
    NodeFS.writeFileSync(NodePath.join(outputDir, "latest.yml"), "version: 1.2.3-proxy.1\n");
    NodeFS.writeFileSync(NodePath.join(outputDir, "other.exe"), "other");

    const artifacts = resolveArtifactPaths(outputDir, "win", "1.2.3-proxy.1", "x64");

    expect(artifacts.map((artifact) => NodePath.basename(artifact.path))).toEqual([
      "T3-Code-1.2.3-proxy.1-x64.exe",
      "T3-Code-1.2.3-proxy.1-x64.exe.blockmap",
      "latest.yml",
    ]);
    expect(artifacts[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifacts[0]?.bytes).toBe(5);
  });
});
