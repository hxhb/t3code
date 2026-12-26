import type { DesktopBackendBootstrap } from "@t3tools/contracts/desktopBootstrap";
import type { DesktopNetworkPreferences, DesktopNetworkUpdate } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as NetService from "./Net.ts";
import { parseLanCidrs } from "./lanCidrs.ts";

export const DEFAULT_PORT = 3773;
export const PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;

export const isAvailable = Effect.fn("desktop.backendPort.isAvailable")(function* (port: number) {
  const net = yield* NetService.NetService;
  for (const host of PROBE_HOSTS) {
    if (!(yield* net.canListenOnHost(port, host))) return false;
  }
  return true;
});

type NetworkSettings = { readonly backendPort?: number; readonly lanExtraCidrs?: string };

export const selectWslPort = Effect.fn("desktop.network.selectWslPort")(function* (
  preferred: number,
  excluded: ReadonlySet<number>,
  probe: (ports: readonly number[]) => Effect.Effect<number | undefined>,
) {
  const source = excluded.has(preferred) || (yield* isAvailable(preferred)) ? "wsl" : "windows";
  if (source === "wsl" && !excluded.has(preferred)) {
    const selected = yield* probe([preferred]);
    if (selected === undefined) return { port: preferred, source, unverified: true } as const;
    if (selected === preferred) return { port: preferred, source } as const;
  }
  let port = DEFAULT_PORT;
  for (let batch = 0; batch < 4; batch++) {
    const candidates: number[] = [];
    for (let offset = 0; offset < 32; offset++, port++) {
      if (excluded.has(port) || port === preferred) continue;
      if (yield* isAvailable(port)) candidates.push(port);
    }
    if (!candidates.length) continue;
    const selected = yield* probe(candidates);
    if (selected === undefined) return { port: candidates[0]!, source, unverified: true } as const;
    if (candidates.includes(selected)) return { port: selected, source } as const;
  }
  return { port: 0, source } as const;
});

export interface WslPortOptions {
  readonly probeWslPorts?: (ports: readonly number[]) => Effect.Effect<number | undefined>;
  readonly reservedPrimaryPort?: number;
  readonly onWslPortSelected?: (port: number, source: "windows" | "wsl") => Effect.Effect<void>;
}

export const resolveWslBinding = Effect.fn("desktop.network.resolveWslBinding")(function* (
  config: WslPortOptions & {
    readonly bootstrap: DesktopBackendBootstrap;
    readonly httpBaseUrl: URL;
  },
  busy: ReadonlySet<number>,
) {
  if (!config.probeWslPorts) return {};
  const excluded = new Set(busy);
  if (config.reservedPrimaryPort !== undefined) excluded.add(config.reservedPrimaryPort);
  const preferred = config.bootstrap.port;
  const selection = yield* selectWslPort(preferred, excluded, config.probeWslPorts);
  if ("unverified" in selection)
    yield* Effect.logWarning("WSL port probe unavailable, verifying at bind", { preferred });
  const { port, source } = selection;
  if (!port) return null;
  if (port === preferred) return {};
  yield* Effect.logWarning("using a temporary WSL backend port", { preferred, port, source });
  if (config.onWslPortSelected) yield* config.onWslPortSelected(port, source);
  const httpBaseUrl = new URL(config.httpBaseUrl);
  httpBaseUrl.port = String(port);
  return { httpBaseUrl, bootstrap: { ...config.bootstrap, port } };
});

const matches = (settings: NetworkSettings, value: DesktopNetworkPreferences) =>
  (settings.backendPort ?? null) === value.port && (settings.lanExtraCidrs ?? "") === value.cidrs;

export function applyNetworkUpdate<Settings extends NetworkSettings>(
  settings: Settings,
  { previous, next }: DesktopNetworkUpdate,
) {
  if (!matches(settings, previous) || matches(settings, next)) return settings;
  const { backendPort: _port, lanExtraCidrs: _cidrs, ...rest } = settings;
  return {
    ...rest,
    ...(next.port === null ? {} : { backendPort: next.port }),
    ...(next.cidrs ? { lanExtraCidrs: next.cidrs } : {}),
  };
}

export const save = Effect.fn("desktop.network.save")(function* <Error>(
  { previous, next }: DesktopNetworkUpdate,
  input: {
    readonly port: number;
    readonly overridden: boolean;
    readonly allowLan: boolean;
    readonly probeWsl?: (port: number) => Effect.Effect<number | undefined>;
    readonly persist: (
      update: DesktopNetworkUpdate,
    ) => Effect.Effect<{ readonly changed: boolean; readonly settings: NetworkSettings }, Error>;
  },
) {
  const cidrs = parseLanCidrs(next.cidrs);
  if (!cidrs) return "invalid" as const;
  if (!input.allowLan && cidrs.join(",") !== previous.cidrs) return "conflict" as const;
  if (input.overridden && next.port !== previous.port) return "conflict" as const;
  const needsPort =
    !input.overridden &&
    next.port !== null &&
    next.port !== input.port &&
    (next.port !== previous.port || cidrs.join(",") === previous.cidrs);
  if (needsPort && !(yield* isAvailable(next.port))) return "unavailable" as const;
  if (needsPort && input.probeWsl) {
    const checked = yield* input.probeWsl(next.port);
    if (checked === undefined) return "probe-failed" as const;
    if (checked !== next.port) return "wsl-unavailable" as const;
  }
  const change = yield* input.persist({
    previous,
    next: { port: next.port, cidrs: cidrs.join(",") },
  });
  if (!change.changed && (!needsPort || !matches(change.settings, previous)))
    return "conflict" as const;
  return "saved" as const;
});
