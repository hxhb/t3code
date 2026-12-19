// oxlint-disable effecttsgo/node-builtin-import -- Runs the real takeover scripts against a temp HOME.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const proxySource = NodePath.join(repoRoot, "scripts/t3-proxy.sh");
const cliSource = NodePath.join(repoRoot, "scripts/t3-cli.sh");
const nodeDir = NodePath.dirname(process.execPath);
const forkVersion = "0.1.16-proxy.5";

// Stands in for the built server CLI: it echoes the environment the wrappers handed it, and it
// records every call so a test can see whether the takeover restarted the service.
const stubCli = [
  'import * as NodeFS from "node:fs";',
  'import * as NodeOS from "node:os";',
  "",
  "const argv = process.argv.slice(2);",
  "if (process.env.STUB_LOG) {",
  '  NodeFS.appendFileSync(process.env.STUB_LOG, argv.join(" ") + NodeOS.EOL);',
  "}",
  "const [command, subcommand] = argv;",
  'if (command === "--version") {',
  '  console.log("t3 v" + (process.env.STUB_VERSION ?? "0.1.16-proxy.5"));',
  '} else if (command === "service" && subcommand === "install") {',
  '  console.log(process.env.STUB_INSTALL_OUT ?? "Service installed");',
  '} else if (command === "service" && subcommand === "status") {',
  '  console.log("Service running");',
  '} else if (command === "service") {',
  '  console.log("service " + subcommand);',
  "} else {",
  "  console.log(",
  '    "argv=" + argv.join(" ") +',
  '      " proxy=" + (process.env.T3CODE_PEER_PROXY ?? "unset") +',
  '      " home=" + (process.env.T3CODE_HOME ?? "unset"),',
  "  );",
  "}",
  "",
].join("\n");

type Sandbox = {
  readonly root: string;
  readonly home: string;
  readonly xdg: string;
  readonly binDir: string;
  readonly base: string;
  readonly dist: string;
  readonly proxy: string;
  readonly cli: string;
  readonly runtime: string;
  readonly stateFile: string;
};

/** The npm layout this repo publishes: dist/bin.mjs, dist/t3-cli.sh and dist/t3-proxy.sh together. */
async function createSandbox(prefix: string): Promise<Sandbox> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  const home = NodePath.join(root, "home");
  const xdg = NodePath.join(root, "xdg");
  const dist = NodePath.join(root, "dist");
  const base = NodePath.join(home, ".t3");
  await NodeFSP.mkdir(home, { recursive: true });
  await NodeFSP.mkdir(xdg, { recursive: true });
  await NodeFSP.mkdir(dist, { recursive: true });
  await NodeFSP.mkdir(NodePath.join(root, "bin"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(dist, "bin.mjs"), stubCli, { mode: 0o755 });
  await NodeFSP.writeFile(
    NodePath.join(root, "package.json"),
    JSON.stringify({
      name: "@ahzknarf/t3code",
      type: "module",
      bin: { t3: "dist/t3-cli.sh", "t3-proxy": "dist/t3-proxy.sh" },
    }),
  );
  for (const name of ["t3-cli.sh", "t3-proxy.sh"]) {
    const target = NodePath.join(dist, name);
    await NodeFSP.copyFile(name === "t3-cli.sh" ? cliSource : proxySource, target);
    await NodeFSP.chmod(target, 0o755);
  }
  await NodeFSP.symlink("../dist/t3-cli.sh", NodePath.join(root, "bin/t3"));
  return {
    root,
    home,
    xdg,
    dist,
    base,
    binDir: NodePath.join(home, ".local/bin"),
    proxy: NodePath.join(dist, "t3-proxy.sh"),
    cli: NodePath.join(dist, "bin.mjs"),
    runtime: NodePath.join(base, "runtime", "versions", forkVersion, "t3"),
    stateFile: NodePath.join(xdg, "t3-proxy", "active-runtime"),
  };
}

const exists = async (file: string): Promise<boolean> => {
  try {
    await NodeFSP.stat(file);
    return true;
  } catch {
    return false;
  }
};

type EnvOverrides = Readonly<Record<string, string | undefined>>;

/** Every child gets its own HOME and config dir, so a test can never touch the real ones. */
function sandboxEnv(overrides: EnvOverrides): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: [nodeDir, "/usr/bin", "/bin"].join(":") };
  for (const [key, value] of Object.entries(overrides)) if (value !== undefined) env[key] = value;
  return env;
}

const proxyEnv = (sandbox: Sandbox, extra: EnvOverrides = {}): EnvOverrides => ({
  HOME: sandbox.home,
  XDG_CONFIG_HOME: sandbox.xdg,
  ...extra,
});

type RunResult = {
  readonly code: number | null;
  readonly output: string;
  readonly timedOut: boolean;
};

function run(input: {
  readonly script: string;
  readonly args?: readonly string[];
  readonly env: EnvOverrides;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}): RunResult {
  const result = NodeChildProcess.spawnSync(input.script, [...(input.args ?? [])], {
    cwd: input.cwd ?? repoRoot,
    env: sandboxEnv(input.env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: input.timeoutMs ?? 60_000,
    killSignal: "SIGKILL",
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error && error.code !== "ETIMEDOUT") throw error;
  return {
    code: result.status,
    output: `${result.stdout}${result.stderr}`,
    timedOut: error?.code === "ETIMEDOUT",
  };
}

/** --apply --no-service with an explicit node, so a version-manager shim on PATH cannot matter. */
const takeoverArgs = (extra: readonly string[] = []): string[] => [
  "--apply",
  "--no-service",
  "--node",
  process.execPath,
  ...extra,
];

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("t3-proxy takeover", () => {
  it("plans without writing a runtime, service.env or takeover record", async () => {
    const sandbox = await createSandbox("t3-proxy-plan-");
    try {
      const result = run({
        script: sandbox.proxy,
        args: ["--node", process.execPath],
        env: proxyEnv(sandbox),
      });
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("takeover     " + sandbox.stateFile);
      expect(result.output).toContain("t3 on PATH");
      expect(await exists(NodePath.join(sandbox.base, "runtime"))).toBe(false);
      expect(await exists(NodePath.join(sandbox.base, "service.env"))).toBe(false);
      expect(await exists(sandbox.stateFile)).toBe(false);
      expect(await exists(NodePath.join(sandbox.binDir, "t3"))).toBe(false);
    } finally {
      await NodeFSP.rm(sandbox.root, { recursive: true, force: true });
    }
  });

  it("seeds a wrapper that defaults T3CODE_PEER_PROXY=1 and delegates through ~/.local/bin", async () => {
    const sandbox = await createSandbox("t3-proxy-default-");
    try {
      const applied = run({
        script: sandbox.proxy,
        args: takeoverArgs(),
        env: proxyEnv(sandbox),
      });
      expect(applied.code, applied.output).toBe(0);
      expect(applied.output).toContain("takeover     " + sandbox.stateFile);

      const wrapper = await NodeFSP.readFile(sandbox.runtime, "utf8");
      expect(wrapper).toContain('export T3CODE_PEER_PROXY="${T3CODE_PEER_PROXY:-1}"');
      // The default home is the home every t3 already reads, so it is not exported.
      expect(wrapper).not.toContain("T3CODE_HOME");
      expect((await NodeFSP.stat(sandbox.runtime)).mode & 0o111).not.toBe(0);

      const shim = NodePath.join(sandbox.binDir, "t3");
      const delegated = run({ script: shim, env: proxyEnv(sandbox) });
      expect(delegated.code, delegated.output).toBe(0);
      expect(delegated.output).toContain("proxy=1 home=unset");

      // An explicit 0 is the caller's choice, not something the wrapper overrides.
      const overridden = run({
        script: shim,
        env: proxyEnv(sandbox, { T3CODE_PEER_PROXY: "0" }),
      });
      expect(overridden.output).toContain("proxy=0 home=unset");

      expect(await NodeFSP.readFile(NodePath.join(sandbox.base, "service.env"), "utf8")).toContain(
        "T3CODE_PEER_PROXY=1",
      );
      expect(await NodeFSP.readFile(sandbox.stateFile, "utf8")).toBe(sandbox.runtime + "\n");
    } finally {
      await NodeFSP.rm(sandbox.root, { recursive: true, force: true });
    }
  });

  it("exports a non-default base dir as T3CODE_HOME unless the caller sets one", async () => {
    const sandbox = await createSandbox("t3-proxy-base-");
    try {
      const customBase = NodePath.join(sandbox.root, "custom-home");
      const applied = run({
        script: sandbox.proxy,
        args: takeoverArgs(["--base-dir", customBase]),
        env: proxyEnv(sandbox),
      });
      expect(applied.code, applied.output).toBe(0);

      const runtime = NodePath.join(customBase, "runtime", "versions", forkVersion, "t3");
      expect(await NodeFSP.readFile(runtime, "utf8")).toContain("T3CODE_HOME='" + customBase + "'");

      const shim = NodePath.join(sandbox.binDir, "t3");
      const delegated = run({ script: shim, env: proxyEnv(sandbox) });
      expect(delegated.code, delegated.output).toBe(0);
      expect(delegated.output).toContain("proxy=1 home=" + customBase);

      const overrideBase = NodePath.join(sandbox.root, "override-home");
      const overridden = run({
        script: shim,
        env: proxyEnv(sandbox, { T3CODE_HOME: overrideBase }),
      });
      expect(overridden.output).toContain("proxy=1 home=" + overrideBase);
    } finally {
      await NodeFSP.rm(sandbox.root, { recursive: true, force: true });
    }
  });

  it("restarts an installed service only when the runtime or service.env changed", async () => {
    const sandbox = await createSandbox("t3-proxy-restart-");
    try {
      const logPath = NodePath.join(sandbox.root, "stub.log");
      const apply = async (args: readonly string[], installOutput: string) => {
        const result = run({
          script: sandbox.proxy,
          args: ["--apply", "--node", process.execPath, ...args],
          env: proxyEnv(sandbox, { STUB_LOG: logPath, STUB_INSTALL_OUT: installOutput }),
        });
        expect(result.code, result.output).toBe(0);
        return result;
      };
      const restarts = async (): Promise<number> => {
        if (!(await exists(logPath))) return 0;
        const lines = (await NodeFSP.readFile(logPath, "utf8")).split("\n");
        return lines.filter((line) => line.startsWith("service restart")).length;
      };
      const installed = "Service installed";
      const alreadyInstalled = "T3 Code service is already installed with " + forkVersion;

      await apply([], installed);
      expect(await restarts()).toBe(0);

      // A fresh --apply that only changes the listen port must reach the running service.
      await apply(["--port", "3775"], alreadyInstalled);
      expect(await restarts()).toBe(1);

      const altCli = NodePath.join(sandbox.dist, "bin-alt.mjs");
      await NodeFSP.copyFile(NodePath.join(sandbox.dist, "bin.mjs"), altCli);
      await apply(["--port", "3775", "--cli", altCli], alreadyInstalled);
      expect(await restarts()).toBe(2);

      // Same wrapper, same service.env: the no-op install stays a no-op.
      await apply(["--port", "3775", "--cli", altCli], alreadyInstalled);
      expect(await restarts()).toBe(2);
    } finally {
      await NodeFSP.rm(sandbox.root, { recursive: true, force: true });
    }
  });

  it("finds the CLI beside the t3-proxy shim instead of handing the shim to node", async () => {
    const sandbox = await createSandbox("t3-proxy-fallback-");
    try {
      const pathBin = NodePath.join(sandbox.root, "path-bin");
      const elsewhere = NodePath.join(sandbox.root, "elsewhere");
      await NodeFSP.mkdir(pathBin, { recursive: true });
      await NodeFSP.mkdir(elsewhere, { recursive: true });
      await NodeFSP.symlink("../dist/t3-proxy.sh", NodePath.join(pathBin, "t3-proxy"));

      const result = run({
        script: proxySource,
        env: proxyEnv(sandbox, {
          PATH: [pathBin, nodeDir, "/usr/bin", "/bin"].join(":"),
        }),
        cwd: elsewhere,
      });
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("cli          " + sandbox.cli);
      expect(result.output).not.toContain(NodePath.join(sandbox.dist, "t3-proxy.sh"));
      expect(result.output).not.toContain("SyntaxError");
      expect(result.output).not.toContain("Cannot find module");
    } finally {
      await NodeFSP.rm(sandbox.root, { recursive: true, force: true });
    }
  });

  it("uninstalls to the official runtime and flags an npm t3 that shadows it", async () => {
    const sandbox = await createSandbox("t3-proxy-uninstall-");
    try {
      const officialDir = NodePath.join(sandbox.base, "runtime", "versions", "0.1.16");
      const officialCli = NodePath.join(officialDir, "t3");
      await NodeFSP.mkdir(officialDir, { recursive: true });
      await NodeFSP.writeFile(officialCli, '#!/bin/sh\necho "t3 v0.1.16"\n', { mode: 0o755 });

      const applied = run({
        script: sandbox.proxy,
        args: takeoverArgs(),
        env: proxyEnv(sandbox),
      });
      expect(applied.code, applied.output).toBe(0);

      // npm's t3 entry ahead of the restored ~/.local/bin shim: exactly the shadow to warn about.
      const npmPrefix = NodePath.join(sandbox.root, "npm");
      const npmDist = NodePath.join(npmPrefix, "dist");
      const npmBin = NodePath.join(npmPrefix, "bin");
      await NodeFSP.mkdir(npmDist, { recursive: true });
      await NodeFSP.mkdir(npmBin, { recursive: true });
      await NodeFSP.copyFile(sandbox.cli, NodePath.join(npmDist, "bin.mjs"));
      await NodeFSP.copyFile(cliSource, NodePath.join(npmDist, "t3-cli.sh"));
      await NodeFSP.chmod(NodePath.join(npmDist, "t3-cli.sh"), 0o755);
      await NodeFSP.symlink("../dist/t3-cli.sh", NodePath.join(npmBin, "t3"));

      const uninstalled = run({
        script: sandbox.proxy,
        args: ["--apply", "--uninstall", "--no-service", "--node", process.execPath],
        env: proxyEnv(sandbox, {
          PATH: [npmBin, sandbox.binDir, nodeDir, "/usr/bin", "/bin"].join(":"),
        }),
      });
      expect(uninstalled.code, uninstalled.output).toBe(0);
      expect(uninstalled.output).toContain("warning      t3 on PATH is");
      expect(uninstalled.output).toContain("npm uninstall -g");

      const serviceEnv = await NodeFSP.readFile(NodePath.join(sandbox.base, "service.env"), "utf8");
      expect(serviceEnv).not.toContain("T3CODE_PEER_PROXY");
      expect(await exists(sandbox.stateFile)).toBe(false);
      expect(await exists(NodePath.join(sandbox.xdg, "t3-proxy"))).toBe(false);

      const restored = NodePath.join(sandbox.binDir, "t3");
      expect(await NodeFSP.readFile(restored, "utf8")).toContain(
        "exec '" + officialCli + '\' "$@"',
      );
      expect((await NodeFSP.stat(restored)).mode & 0o111).not.toBe(0);

      // With the record gone, npm's t3 entry runs the bundled CLI without proxy defaults.
      const afterUninstall = run({
        script: NodePath.join(npmDist, "t3-cli.sh"),
        env: proxyEnv(sandbox),
      });
      expect(afterUninstall.code, afterUninstall.output).toBe(0);
      expect(afterUninstall.output).toContain("proxy=unset home=unset");
    } finally {
      await NodeFSP.rm(sandbox.root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("t3 bin entry", () => {
  it("runs the bundled CLI until a runtime is pinned, then delegates and guards recursion", async () => {
    const sandbox = await createSandbox("t3-cli-takeover-");
    try {
      const entry = NodePath.join(sandbox.root, "bin/t3");
      const direct = run({ script: entry, env: proxyEnv(sandbox) });
      expect(direct.code, direct.output).toBe(0);
      expect(direct.output).toContain("proxy=unset home=unset");

      const customBase = NodePath.join(sandbox.root, "custom-home");
      const applied = run({
        script: sandbox.proxy,
        args: takeoverArgs(["--base-dir", customBase]),
        env: proxyEnv(sandbox),
      });
      expect(applied.code, applied.output).toBe(0);

      const delegated = run({ script: entry, env: proxyEnv(sandbox) });
      expect(delegated.code, delegated.output).toBe(0);
      expect(delegated.output).toContain("proxy=1 home=" + customBase);

      const bypassed = run({
        script: entry,
        env: proxyEnv(sandbox, { T3CODE_PROXY_BYPASS_TAKEOVER: "1" }),
      });
      expect(bypassed.code, bypassed.output).toBe(0);
      expect(bypassed.output).toContain("proxy=unset home=unset");

      // A record that names this very script, typed with ".." or fully resolved, must run the
      // bundled CLI here instead of exec'ing itself.
      await NodeFSP.mkdir(NodePath.dirname(sandbox.stateFile), { recursive: true });
      for (const record of [
        sandbox.dist + "/../dist/t3-cli.sh",
        NodePath.join(sandbox.dist, "t3-cli.sh"),
      ]) {
        await NodeFSP.writeFile(sandbox.stateFile, record + "\n");
        const guarded = run({ script: entry, env: proxyEnv(sandbox), timeoutMs: 15_000 });
        expect(guarded.timedOut).toBe(false);
        expect(guarded.code, guarded.output).toBe(0);
        expect(guarded.output).toContain("proxy=unset home=unset");
      }
    } finally {
      await NodeFSP.rm(sandbox.root, { recursive: true, force: true });
    }
  });
});
