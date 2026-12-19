// oxlint-disable effecttsgo/node-builtin-import -- The broker CLI is standalone and runs on bare Node.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { createBrokerServer } from "../../apps/server/src/peer/sshBroker/server.ts";
import { SshBrokerStore } from "../../apps/server/src/peer/sshBroker/store.ts";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3790;
const DEFAULT_STATE_DIR_NAME = ".t3-ssh-broker";

const HELP = [
  "t3-ssh-broker - SSH HTTP MCP broker",
  "",
  "Usage: t3-ssh-broker [options]",
  "",
  "Options:",
  "  --host <address>      Bind address (default 127.0.0.1, env T3_SSH_BROKER_HOST)",
  "  --port <port>         Listen port (default 3790, env T3_SSH_BROKER_PORT)",
  "  --state-dir <path>    State directory (default ~/.t3-ssh-broker, env T3_SSH_BROKER_STATE_DIR)",
  "  --print-tokens        Print the admin and MCP tokens, then exit",
  "  --help                Show this help",
  "",
  "The MCP endpoint is POST /mcp with the MCP token. Admin routes live under /admin and require the admin token.",
].join("\n");

export interface CliOptions {
  readonly host: string;
  readonly port: number;
  readonly stateDir: string;
  readonly printTokens: boolean;
  readonly help: boolean;
}

export interface CliEnvironment {
  readonly T3_SSH_BROKER_HOST?: string | undefined;
  readonly T3_SSH_BROKER_PORT?: string | undefined;
  readonly T3_SSH_BROKER_STATE_DIR?: string | undefined;
  readonly HOME?: string | undefined;
}

export function defaultStateDir(environment: CliEnvironment = process.env): string {
  return NodePath.join(environment.HOME ?? NodeOS.homedir(), DEFAULT_STATE_DIR_NAME);
}

export function parseCliArgs(
  argv: ReadonlyArray<string>,
  environment: CliEnvironment = process.env,
): CliOptions {
  const parsed = NodeUtil.parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      "state-dir": { type: "string" },
      "print-tokens": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const host = parsed.values.host ?? environment.T3_SSH_BROKER_HOST ?? DEFAULT_HOST;
  const portText = parsed.values.port ?? environment.T3_SSH_BROKER_PORT ?? String(DEFAULT_PORT);
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${portText}"`);
  }
  const stateDir =
    parsed.values["state-dir"] ??
    environment.T3_SSH_BROKER_STATE_DIR ??
    defaultStateDir(environment);
  return {
    host,
    port,
    stateDir,
    printTokens: parsed.values["print-tokens"] === true,
    help: parsed.values.help === true,
  };
}

export async function runCli(
  argv: ReadonlyArray<string> = process.argv.slice(2),
  environment: CliEnvironment = process.env,
): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv, environment);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write("Run with --help for usage.\n");
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const store = new SshBrokerStore({ stateDir: options.stateDir });
  if (options.printTokens) {
    const tokens = store.getTokens();
    process.stdout.write(`adminToken: ${tokens.adminToken}\n`);
    process.stdout.write(`mcpToken: ${tokens.mcpToken}\n`);
    return 0;
  }

  const { server } = createBrokerServer({ store });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  const origin =
    address !== null && typeof address !== "string"
      ? `http://${options.host}:${address.port}`
      : `http://${options.host}:${options.port}`;
  process.stdout.write(`t3 ssh broker listening on ${origin}\n`);
  process.stdout.write(`state dir: ${store.stateDir}\n`);
  process.stdout.write(
    `tokens file: ${store.tokensFile} (run with --print-tokens to display the tokens)\n`,
  );

  return await new Promise<number>((resolve) => {
    const shutdown = () => {
      server.closeAllConnections();
      server.close(() => resolve(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

if (import.meta.main) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
