// oxlint-disable effecttsgo/node-builtin-import -- stages the npm package with node:fs and publishes it with node:child_process.
// Publishes this fork's server bundle to your own npm scope, leaving the repo untouched.
//
//   node scripts/publish-npm-fork.ts --package @you/t3code --dry-run
//   node scripts/publish-npm-fork.ts --package @you/t3code
//
// build:   pnpm exec vp run --filter t3 build with APP_VERSION, so the packed client and server
//          report the published version instead of the manifest version at the last tag.
// stage:   pnpm deploy resolves the workspace graph into a temp dir, apps/server/dist is copied in,
//          scripts/ssh-broker/cli.ts is bundled into dist/t3-ssh-broker.mjs, and the manifest keeps
//          only the runtime externals the bundle loads from disk
//          (scripts/lib/cli-external-packages.ts), pinned to the versions in node_modules.
// publish: npm publish runs in the staging dir. Nothing outside it and the build outputs changes.
// service: --service then installs the published package globally and hands the boot service to it
//          through scripts/t3-proxy.sh, reusing the official data directory. The package also
//          ships that same script as `t3-proxy` and scripts/install-fork.sh as `dist/install.sh`,
//          so any other host can install with one command and take over without a checkout;
//          `t3-proxy upgrade` moves an installed host, and `t3-proxy uninstall` gives the
//          service back to the official build.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as Schema from "effect/Schema";

import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { DEFAULT_FORK_PACKAGE, forkRelease } from "./lib/fork-version.ts";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const serverDir = NodePath.join(repoRoot, "apps/server");
const serverDist = NodePath.join(serverDir, "dist");

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const NPM_FORK_README = "docs/fork/npm-README.md";

class PublishNpmForkError extends Schema.TaggedError<PublishNpmForkError>()("PublishNpmForkError", {
  message: Schema.String,
}) {}

const fail = (message: string): never => {
  throw new PublishNpmForkError({ message });
};

const log = (message: string) => process.stdout.write(`[publish-npm] ${message}\n`);

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
const isWindows = process.platform === "win32";

const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
): void => {
  log(`$ ${[command, ...args].join(" ")}`);
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...options.env },
    stdio: "inherit",
    shell: isWindows,
  });
  if (result.error !== undefined) fail(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited with code ${result.status}`);
};

const capture = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string } = {},
): string | undefined => {
  try {
    return NodeChildProcess.execFileSync(command, args, {
      cwd: options.cwd ?? repoRoot,
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "ignore"],
      shell: isWindows,
    }).trim();
  } catch {
    return undefined;
  }
};

const readJson = <T>(path: string): T => JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;

type PackageManifest = {
  readonly name?: string;
  readonly version?: string;
  readonly license?: string;
  readonly engines?: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
};

/** `pnpm deploy` leaves catalog: specs unresolved, and npm cannot install a catalog spec. */
const installedPackageVersion = (name: string): string | undefined => {
  try {
    const manifest = readJson<PackageManifest>(
      NodePath.join(serverDir, "node_modules", name, "package.json"),
    );
    return manifest.version;
  } catch {
    return undefined;
  }
};

/** npm 11 skips dependency lifecycle scripts unless the install names them in allow-scripts. */
const dependencyInstallScripts = (name: string): ReadonlyArray<string> => {
  try {
    const manifest = readJson<{ readonly scripts?: Record<string, string> }>(
      NodePath.join(serverDir, "node_modules", name, "package.json"),
    );
    return ["preinstall", "install", "postinstall"].filter(
      (hook) => manifest.scripts?.[hook] !== undefined,
    );
  } catch {
    return [];
  }
};

/** Patch names are file-encoded: @scope__name@version.patch. */
const patchedRuntimeExternals = (dependencies: Record<string, string>): ReadonlyArray<string> => {
  const patchDir = NodePath.join(repoRoot, "patches");
  if (!NodeFS.existsSync(patchDir)) return [];
  return NodeFS.readdirSync(patchDir).flatMap((file) => {
    const base = file.replace(/\.patch$/, "");
    const at = base.lastIndexOf("@");
    const name = (at > 0 ? base.slice(0, at) : base).replace("__", "/");
    return name in dependencies ? [name] : [];
  });
};

const resolvePackageName = (explicit: string | undefined): string => {
  const requested = explicit?.trim() || process.env.T3CODE_FORK_PACKAGE?.trim();
  if (requested !== undefined && requested !== "") {
    if (!PACKAGE_NAME_PATTERN.test(requested))
      fail(`--package "${requested}" is not a valid npm name.`);
    if (requested === "t3")
      fail("The unscoped name t3 belongs to upstream; use @your-npm-user/t3code.");
    return requested;
  }
  return DEFAULT_FORK_PACKAGE;
};

const buildServer = (version: string): void => {
  log(`Building t3 ${version}`);
  run("pnpm", ["exec", "vp", "run", "--filter", "t3", "build"], {
    env: { APP_VERSION: version },
  });
  for (const required of ["bin.mjs", "client/index.html"]) {
    const path = NodePath.join(serverDist, required);
    if (!NodeFS.existsSync(path))
      fail(`Build did not produce ${NodePath.relative(repoRoot, path)}.`);
  }
  const reported = capture("node", [NodePath.join(serverDist, "bin.mjs"), "--version"], {
    cwd: serverDir,
  });
  if (NodeUtil.stripVTControlCharacters(reported ?? "") !== `t3 v${version}`) {
    fail(`Built bundle reports "${reported ?? "nothing"}", expected ${version}.`);
  }
  log(`Built bundle reports ${reported}`);
};

const countRemovedSourcemaps = (directory: string): number => {
  let removed = 0;
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      removed += countRemovedSourcemaps(entryPath);
      continue;
    }
    if (!entry.name.endsWith(".map")) continue;
    NodeFS.rmSync(entryPath);
    removed += 1;
  }
  return removed;
};

/** Highest `NNN_Name.ts` id; npm-installed releases report it for cross-track update checks. */
const latestMigrationId = (): number => {
  const migrationsDir = NodePath.join(serverDir, "src/persistence/Migrations");
  const ids = NodeFS.readdirSync(migrationsDir).flatMap((name) => {
    const id = /^(\d+)_\w+\.ts$/.exec(name)?.[1];
    return id === undefined ? [] : [Number(id)];
  });
  return Math.max(0, ...ids);
};

type PublishInput = {
  readonly commit: string;
  readonly packageName: string;
  readonly version: string;
  readonly stageDir: string;
  readonly access: string;
  readonly tag: string;
  readonly otp: string | undefined;
  readonly dryRun: boolean;
  readonly keepSourcemaps: boolean;
};

const stagePackage = (input: PublishInput): void => {
  log(`Staging production dependencies in ${input.stageDir}`);
  run("pnpm", ["--filter", "t3", "deploy", "--prod", "--legacy", input.stageDir]);

  const stagedDist = NodePath.join(input.stageDir, "dist");
  NodeFS.rmSync(stagedDist, { recursive: true, force: true });
  NodeFS.cpSync(serverDist, stagedDist, { recursive: true });
  if (!input.keepSourcemaps) {
    log(`Removed ${countRemovedSourcemaps(stagedDist)} sourcemap files from the staged dist`);
  }
  // Ships the service takeover, upgrade and restore tool as `t3-proxy`.
  const packagedService = NodePath.join(stagedDist, "t3-proxy.sh");
  NodeFS.copyFileSync(serviceScript, packagedService);
  NodeFS.chmodSync(packagedService, 0o755);
  // The t3 bin entry hands off to whatever runtime t3-proxy pinned, so it ships too.
  if (!NodeFS.existsSync(cliEntryScript)) fail(`Missing ${cliEntryScript}.`);
  const packagedCli = NodePath.join(stagedDist, "t3-cli.sh");
  NodeFS.copyFileSync(cliEntryScript, packagedCli);
  NodeFS.chmodSync(packagedCli, 0o755);
  // One-command install: curl -fsSL https://unpkg.com/<package>/dist/install.sh | sh.
  if (!NodeFS.existsSync(installScript)) fail(`Missing ${installScript}.`);
  const packagedInstall = NodePath.join(stagedDist, "install.sh");
  NodeFS.copyFileSync(installScript, packagedInstall);
  NodeFS.chmodSync(packagedInstall, 0o755);
  // Ships the SSH broker as one ESM file, so an npm install needs no checkout or extra dependency.
  const brokerBundle = NodePath.join(stagedDist, "t3-ssh-broker.mjs");
  run("pnpm", [
    "--filter",
    "@t3tools/scripts",
    "exec",
    "esbuild",
    sshBrokerCli,
    "--bundle",
    "--platform=node",
    "--format=esm",
    "--target=node22",
    // A bundle is always the entry module; Node 22.16 reports import.meta.main as undefined.
    "--define:import.meta.main=true",
    `--outfile=${brokerBundle}`,
  ]);
  const bundled = NodeFS.readFileSync(brokerBundle, "utf8");
  if (!bundled.startsWith("#!")) {
    NodeFS.writeFileSync(
      brokerBundle,
      `#!/usr/bin/env node
${bundled}`,
    );
  }
  NodeFS.chmodSync(brokerBundle, 0o755);
  const brokerHelp = capture("node", [brokerBundle, "--help"]);
  if (brokerHelp === undefined || !brokerHelp.includes("t3-ssh-broker")) {
    fail(`Staged ${NodePath.basename(brokerBundle)} did not print its help.`);
  }
  // The npm page renders the concise file; docs/fork/README.md stays the repo guide.
  const readme = NodePath.join(repoRoot, NPM_FORK_README);
  if (!NodeFS.existsSync(readme)) fail(`Missing ${NPM_FORK_README}.`);
  NodeFS.copyFileSync(readme, NodePath.join(input.stageDir, "README.md"));
  const stagedVersion = capture("node", [NodePath.join(stagedDist, "bin.mjs"), "--version"], {
    cwd: input.stageDir,
  });
  if (NodeUtil.stripVTControlCharacters(stagedVersion ?? "") !== `t3 v${input.version}`) {
    fail(
      `Staged bundle reports "${stagedVersion ?? "nothing"}", expected ${input.version}. ` +
        "Rebuild without --skip-build, or pass the version the build actually carries.",
    );
  }

  const deployed = readJson<PackageManifest>(NodePath.join(input.stageDir, "package.json"));
  const server = readJson<PackageManifest>(NodePath.join(serverDir, "package.json"));
  // Pin what this build actually ran with: ranges drift (node-pty publishes betas), and
  // pnpm leaves catalog: specs unresolved, which npm cannot install.
  const dependencies = Object.fromEntries(
    Object.entries(selectCliRuntimeExternalDependencies(deployed.dependencies ?? {})).map(
      ([name, spec]) => {
        const installed = installedPackageVersion(name);
        return [
          name,
          installed ??
            fail(`${name} (${spec}) is not installed under apps/server; run pnpm install.`),
        ];
      },
    ),
  );
  const patched = patchedRuntimeExternals(dependencies).filter((name) => name !== finderName);
  if (patched.length > 0) {
    log(
      `Note: ${patched.join(", ")} carry repo patches that npm installs cannot apply; ` +
        "the published package uses the registry code for them.",
    );
  }
  const manifest = {
    name: input.packageName,
    version: input.version,
    description:
      "T3 Code CLI (fork build). Bundled server and web client; runs without a workspace checkout.",
    license: server.license ?? "MIT",
    type: "module",
    // npm publish removes bin entries written with a leading "./", so keep them bare.
    bin: {
      t3: "dist/t3-cli.sh",
      "t3-proxy": "dist/t3-proxy.sh",
      "t3-ssh-broker": "dist/t3-ssh-broker.mjs",
    },
    files: ["dist"],
    engines: server.engines ?? { node: ">=22.16" },
    dependencies,
    t3code: { databaseMigration: latestMigrationId(), sourceCommit: input.commit },
    publishConfig: { access: input.access },
  };
  log(`Manifest keeps ${Object.keys(dependencies).length} runtime external dependencies`);

  for (const leftover of [
    "node_modules",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".modules.yaml",
  ]) {
    NodeFS.rmSync(NodePath.join(input.stageDir, leftover), { recursive: true, force: true });
  }
  const finderManifest = stageFileFinder(input.stageDir, dependencies);
  NodeFS.writeFileSync(
    NodePath.join(input.stageDir, "package.json"),
    `${JSON.stringify({ ...manifest, ...finderManifest }, null, 2)}\n`,
  );
};

const finderName = "@ff-labs/fff-node";

export function stageFileFinder(stageDir: string, dependencies: Readonly<Record<string, string>>) {
  const finderDir = NodePath.join(serverDir, "node_modules", finderName);
  const finder = readJson<PackageManifest>(NodePath.join(finderDir, "package.json"));
  const nativePackages = finder.optionalDependencies;
  if (
    !dependencies[finderName] ||
    !dependencies["ffi-rs"] ||
    finder.version !== dependencies[finderName] ||
    !nativePackages ||
    !Object.keys(nativePackages).length ||
    !Object.entries(nativePackages).every(
      ([name, version]) => name.startsWith("@ff-labs/fff-bin-") && version === finder.version,
    )
  ) {
    return fail(
      "Unexpected fff-node native package layout. Check the workspace search patch before publishing.",
    );
  }
  const bundledFinder = NodePath.join(stageDir, "node_modules", finderName);
  NodeFS.mkdirSync(NodePath.join(bundledFinder, "dist"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(bundledFinder, "package.json"),
    JSON.stringify({
      name: finderName,
      version: finder.version,
      license: finder.license,
      type: "module",
      main: "./dist/index.js",
    }),
  );
  for (const file of ["README.md", "dist/index.js"]) {
    NodeFS.copyFileSync(NodePath.join(finderDir, file), NodePath.join(bundledFinder, file));
  }
  const { FileFinder } = NodeModule.createRequire(NodePath.join(serverDir, "package.json"))(
    finderName,
  ) as {
    FileFinder: { prototype: Record<string, unknown> };
  };
  for (const method of [
    "mixedSearchAsync",
    "fileSearchAsync",
    "directorySearchAsync",
    "grepAsync",
    "scanFilesAsync",
    "watchAsync",
    "getScanProgressAsync",
  ]) {
    if (typeof FileFinder.prototype[method] !== "function")
      fail(`Missing fff-node ${method}. Run vp i before packaging.`);
  }
  return { bundleDependencies: [finderName], optionalDependencies: nativePackages };
}

type InstallCommand = { readonly args: ReadonlyArray<string>; readonly display: string };

/** npm 11 skips dependency lifecycle scripts unless the install names them. */
const installCommand = (input: PublishInput): InstallCommand => {
  const manifest = readJson<PackageManifest>(NodePath.join(input.stageDir, "package.json"));
  const allowScripts = Object.keys(manifest.dependencies ?? {}).filter(
    (name) => dependencyInstallScripts(name).length > 0,
  );
  const args = ["install", "-g", `${input.packageName}@${input.version}`];
  if (allowScripts.length > 0) args.push(`--allow-scripts=${allowScripts.join(",")}`);
  return { args, display: ["npm", ...args].join(" ") };
};

const publishPackage = (input: PublishInput): void => {
  const args = ["publish", "--access", input.access, "--tag", input.tag];
  if (input.dryRun) args.push("--dry-run");
  run("npm", args, {
    cwd: input.stageDir,
    ...(input.otp ? { env: { npm_config_otp: input.otp } } : {}),
  });
  const oneCommand = `curl -fsSL https://unpkg.com/${input.packageName}/dist/install.sh | sh`;
  if (input.dryRun) {
    log(`Dry run complete: ${input.packageName}@${input.version} was packed, not published`);
    log(`Install in one command: ${oneCommand}`);
    log(`Or install manually: ${installCommand(input).display}`);
    return;
  }
  log(
    `Submitted ${input.packageName}@${input.version} with dist-tag ${input.tag}. Verify registry availability before upgrading.`,
  );
  log(`Install in one command: ${oneCommand}`);
  log(`Or install manually: ${installCommand(input).display}`);
  log("Then take over this host's boot service: t3-proxy install --base-dir <t3 home>");
  log("Upgrade later: t3-proxy upgrade");
};

type ServiceInput = {
  readonly packageName: string;
  readonly version: string;
  readonly baseDir: string;
  readonly binDir: string;
  readonly node: string | undefined;
  readonly host: string | undefined;
  readonly port: string | undefined;
  readonly allowDowngrade: boolean;
  readonly seedOnly: boolean;
  readonly skipGlobalInstall: boolean;
  readonly dryRun: boolean;
};

const serviceScript = NodePath.join(repoRoot, "scripts/t3-proxy.sh");
const cliEntryScript = NodePath.join(repoRoot, "scripts/t3-cli.sh");
const installScript = NodePath.join(repoRoot, "scripts/install-fork.sh");
const sshBrokerCli = NodePath.join(repoRoot, "scripts/ssh-broker/cli.ts");

/** The shims on PATH may still point at an older runtime, so resolve the install by package. */
const globalCliPath = (packageName: string): string => {
  const root = capture("npm", ["root", "-g"]);
  if (root === undefined || root === "") return fail("npm root -g returned nothing.");
  return NodePath.join(root, packageName, "dist", "bin.mjs");
};

/** Hands the boot service to the published build, keeping the official data directory. */
const runServiceTakeover = (input: ServiceInput, install: InstallCommand): void => {
  if (!NodeFS.existsSync(serviceScript)) fail(`Missing ${serviceScript}.`);
  if (input.dryRun) {
    log("Service takeover: plan only, nothing is installed or restarted");
    run("bash", [
      serviceScript,
      "--base-dir",
      input.baseDir,
      "--bin-dir",
      input.binDir,
      "--package",
      input.packageName,
      ...(input.node === undefined ? [] : ["--node", input.node]),
      // The published CLI is not on PATH yet, so plan against the build that was just staged.
      "--cli",
      NodePath.join(serverDist, "bin.mjs"),
      ...(input.host === undefined ? [] : ["--host", input.host]),
      ...(input.port === undefined ? [] : ["--port", input.port]),
    ]);
    return;
  }
  if (input.skipGlobalInstall) {
    log(`Skipping the global install; assuming ${input.packageName}@${input.version} is on PATH`);
  } else {
    run("npm", install.args);
  }
  const cli = globalCliPath(input.packageName);
  if (!NodeFS.existsSync(cli)) {
    fail(`${cli} is missing; run the install step or drop --skip-global-install.`);
  }
  const args = [
    serviceScript,
    "--apply",
    "--base-dir",
    input.baseDir,
    "--bin-dir",
    input.binDir,
    "--package",
    input.packageName,
    "--cli",
    cli,
    ...(input.node === undefined ? [] : ["--node", input.node]),
    ...(input.host === undefined ? [] : ["--host", input.host]),
    ...(input.port === undefined ? [] : ["--port", input.port]),
    ...(input.allowDowngrade ? ["--allow-downgrade"] : []),
    ...(input.seedOnly ? ["--no-service"] : []),
  ];
  try {
    run("bash", args);
  } catch (error) {
    throw new PublishNpmForkError({
      message:
        `${(error as Error).message}\nService takeover failed for ` +
        `${input.packageName}@${input.version}. Fix the cause, then run: ` +
        `npm install -g ${input.packageName}@${input.version} && ` +
        `bash ${NodePath.relative(repoRoot, serviceScript)} --apply --base-dir ${input.baseDir}`,
    });
  }
};

const usage = `Publish this fork's t3 bundle to your own npm scope.

  node scripts/publish-npm-fork.ts --package @you/t3code [options]

  --package <name>     Scoped package name. Default: ${DEFAULT_FORK_PACKAGE}.
  --version <semver>   Assert the configured fork version.
  --dev                Local .dev.N build without publishing or installing.
  --suffix <label>     Compatibility flag. Only proxy is accepted.
  --stage-dir <path>   Empty staging directory. Defaults to a unique temporary directory.
  --tag <dist-tag>     npm dist-tag. Default: latest.
  --access <level>     public or restricted. Default: public.
  --otp <code>         One-time password for the publish.
  --dry-run            Build, stage and pack, but do not publish.
  --no-publish         Create a local npm tarball without publishing.
  --skip-build         Reuse apps/server/dist from an earlier build.
  --keep-sourcemaps    Publish .map files too (about 2x the unpacked size).
  --service            Install the published package and hand it this host's boot service.
                       The package ships the same tool as \`t3-proxy\` for other hosts.
  --service-base-dir   T3 home the service serves. Default: $T3CODE_HOME or ~/.t3.
  --service-bin-dir    Where the t3 and t3-proxy shims go. Default: ~/.local/bin.
  --service-node       Node binary the service runs. Default: node on PATH.
  --service-host       Write T3CODE_HOST to service.env instead of keeping the current value.
  --service-port       Write T3CODE_PORT to service.env instead of keeping the current value.
  --service-seed-only  With --service: seed runtime and shims, skip the service install.
  --skip-global-install  With --service: skip npm install -g; use the package already on PATH.
  --allow-downgrade    Allow replacing a newer installed service, as a prerelease version needs.
                       \`t3-proxy --apply --uninstall\` restores the official service.
  --help               Print this text.`;

/** `as const` keeps each option's literal type, so parseArgs types every value by name. */
const parseCli = () =>
  NodeUtil.parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    strict: true,
    options: {
      package: { type: "string" },
      version: { type: "string" },
      dev: { type: "boolean", default: false },
      suffix: { type: "string", default: "proxy" },
      "stage-dir": { type: "string" },
      tag: { type: "string" },
      access: { type: "string", default: "public" },
      otp: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "no-publish": { type: "boolean", default: false },
      "skip-build": { type: "boolean", default: false },
      "keep-sourcemaps": { type: "boolean", default: false },
      service: { type: "boolean", default: false },
      "service-base-dir": { type: "string" },
      "service-bin-dir": { type: "string" },
      "service-node": { type: "string" },
      "service-host": { type: "string" },
      "service-port": { type: "string" },
      "service-seed-only": { type: "boolean", default: false },
      "skip-global-install": { type: "boolean", default: false },
      "allow-downgrade": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    } as const,
  });

const readCliValues = (): ReturnType<typeof parseCli>["values"] => {
  try {
    return parseCli().values;
  } catch (error) {
    return fail(`${(error as Error).message}\n\n${usage}`);
  }
};

const main = (): void => {
  const values = readCliValues();
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  if (values.access !== "public" && values.access !== "restricted") {
    fail(`--access must be public or restricted, got "${values.access}".`);
  }
  const serviceFlags =
    values["service-base-dir"] !== undefined ||
    values["service-bin-dir"] !== undefined ||
    values["service-node"] !== undefined ||
    values["service-host"] !== undefined ||
    values["service-port"] !== undefined ||
    values["service-seed-only"] ||
    values["skip-global-install"] ||
    values["allow-downgrade"];
  if (serviceFlags && !values.service) {
    fail("--service-base-dir, --service-host and the other install flags need --service.");
  }
  if (values["service-port"] !== undefined && !/^\d+$/.test(values["service-port"])) {
    fail(`--service-port "${values["service-port"]}" is not a number.`);
  }

  const packageName = resolvePackageName(values.package);
  const release = forkRelease(repoRoot, { fs: NodeFS, path: NodePath, capture });
  const tag = values.tag?.trim() || (values.dev ? "dev" : "latest");
  if (!/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(tag)) fail("Invalid npm dist-tag.");
  if (values.dev && (tag === "latest" || values.service || values.otp))
    fail("Development builds cannot publish to latest or install a service.");
  const noPublish = values["no-publish"] || values.dev;
  if (process.env.T3CODE_FORK_BUILD_HEAD && process.env.T3CODE_FORK_BUILD_HEAD !== release.head)
    fail("The desktop and npm commits differ.");
  const version = release.resolve({
    dev: values.dev,
    dryRun: values["dry-run"],
    explicit: values.version,
    envVersion: process.env.APP_VERSION?.trim(),
    suffix: values.suffix,
    reserved: process.env.T3CODE_FORK_DEV_RESERVATION,
  });
  if (!values.dev && !values["dry-run"]) {
    if (values["skip-build"]) fail("Release builds cannot reuse unverified output.");
    release.preflight(packageName, !noPublish);
  }
  const stageDir =
    values["stage-dir"] !== undefined
      ? NodePath.resolve(values["stage-dir"])
      : NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-npm-"));
  if (NodeFS.existsSync(stageDir) && NodeFS.readdirSync(stageDir).length)
    fail(`Staging directory is not empty: ${stageDir}`);
  const input: PublishInput = {
    commit: release.head,
    packageName,
    version,
    stageDir,
    access: values.access,
    tag,
    otp: values.otp,
    dryRun: values["dry-run"],
    keepSourcemaps: values["keep-sourcemaps"],
  };

  log(`${packageName}@${version} (dist-tag ${tag}, access ${values.access})`);
  const describe = capture("git", ["describe", "--tags", "--always"]);
  const dirty = capture("git", ["status", "--porcelain"]) !== "";
  log(`Source: ${describe ?? "unknown"}${dirty ? " (working tree has uncommitted changes)" : ""}`);

  if (values["skip-build"]) {
    log("Skipping the build; reusing apps/server/dist");
    if (!NodeFS.existsSync(NodePath.join(serverDist, "bin.mjs"))) {
      fail("apps/server/dist/bin.mjs is missing; run without --skip-build.");
    }
  } else {
    buildServer(version);
  }
  stagePackage(input);
  const packed = capture("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    cwd: stageDir,
  });
  if (!packed) return fail("Cannot inspect the npm package.");
  const [metadata] = JSON.parse(packed) as Array<{
    version: string;
    files: Array<{ path: string }>;
  }>;
  if (
    metadata?.version !== input.version ||
    !["dist/index.js", "package.json"].every((name) =>
      metadata.files.some((file) => file.path === `node_modules/@ff-labs/fff-node/${name}`),
    )
  ) {
    fail("npm package is missing the patched file finder or has the wrong version.");
  }
  if (noPublish) {
    if (!input.dryRun) {
      const output = NodePath.resolve(
        process.env.T3CODE_FORK_OUTPUT_DIR || NodePath.join(repoRoot, "release"),
      );
      NodeFS.mkdirSync(output, { recursive: true });
      run("npm", ["pack", "--ignore-scripts", "--pack-destination", output], { cwd: stageDir });
    }
    log(`Staged ${version} at ${stageDir} without publishing.`);
  } else {
    if (!input.dryRun) release.preflight(packageName, true);
    publishPackage(input);
  }
  if (values.service) {
    runServiceTakeover(
      {
        packageName,
        version,
        baseDir:
          values["service-base-dir"] === undefined
            ? process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3")
            : NodePath.resolve(values["service-base-dir"]),
        binDir:
          values["service-bin-dir"] === undefined
            ? NodePath.join(NodeOS.homedir(), ".local", "bin")
            : NodePath.resolve(values["service-bin-dir"]),
        node:
          values["service-node"] === undefined
            ? undefined
            : NodePath.resolve(values["service-node"]),
        host: values["service-host"],
        port: values["service-port"],
        allowDowngrade: values["allow-downgrade"],
        seedOnly: values["service-seed-only"],
        skipGlobalInstall: values["skip-global-install"],
        dryRun: input.dryRun,
      },
      installCommand(input),
    );
  }
};

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    process.stderr.write(`[publish-npm] ${error.message}\n`);
    process.exitCode = 1;
  }
}
