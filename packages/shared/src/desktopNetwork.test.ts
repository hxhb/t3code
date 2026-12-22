import { assert, it } from "@effect/vitest";
import type { DesktopNetworkUpdate } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as NetService from "./Net.ts";
import { applyNetworkUpdate, save, selectWslPort } from "./desktopNetwork.ts";

const previous = { port: null, cidrs: "" };
const next = { port: 17773, cidrs: "203.0.113.0/24" };

it.effect("checks both fields before writing and rejects stale edits", () =>
  Effect.gen(function* () {
    let settings: { backendPort?: number; lanExtraCidrs?: string } = {};
    let writes = 0;
    const input = {
      port: 3773,
      overridden: false,
      allowLan: true,
      persist: Effect.fn("test.persist")((update: typeof DesktopNetworkUpdate.Type) =>
        Effect.sync(() => {
          const updated = applyNetworkUpdate(settings, update);
          const changed = settings !== updated;
          settings = updated;
          if (changed) writes++;
          return { settings, changed };
        }),
      ),
    };
    assert.equal(yield* save({ previous, next: { ...next, port: 17774 } }, input), "unavailable");
    assert.equal(
      yield* save({ previous, next: { ...next, cidrs: "0.0.0.0/0" } }, input),
      "invalid",
    );
    assert.equal(yield* save({ previous, next }, { ...input, allowLan: false }), "conflict");
    assert.equal(yield* save({ previous, next }, { ...input, overridden: true }), "conflict");
    assert.equal(
      yield* save({ previous, next }, { ...input, probeWsl: () => Effect.succeed(0) }),
      "wsl-unavailable",
    );
    assert.equal(
      yield* save({ previous, next }, { ...input, probeWsl: () => Effect.undefined }),
      "probe-failed",
    );
    assert.equal(writes, 0);
    assert.equal(yield* save({ previous, next }, input), "saved");
    assert.equal(yield* save({ previous, next: { ...next, port: 12345 } }, input), "conflict");
    assert.equal(writes, 1);
    assert.deepEqual(settings, { backendPort: 17773, lanExtraCidrs: next.cidrs });
    const changedNetworks = { ...next, cidrs: "198.51.100.0/24" };
    const fallback = { ...input, probeWsl: () => Effect.succeed(0) };
    assert.equal(yield* save({ previous: next, next: changedNetworks }, fallback), "saved");
    assert.equal(
      yield* save({ previous: changedNetworks, next: changedNetworks }, fallback),
      "wsl-unavailable",
    );
    assert.equal(
      yield* save(
        { previous: changedNetworks, next: { ...next, cidrs: "" } },
        { ...input, overridden: true },
      ),
      "saved",
    );
    assert.deepEqual(settings, { backendPort: 17773 });
  }).pipe(
    Effect.provideService(NetService.NetService, {
      ...NetService.make(),
      canListenOnHost: (port, host) => Effect.succeed(port !== 17774 || host !== "0.0.0.0"),
    }),
  ),
);

it.effect("selects a port free on both hosts without reusing the primary or failed ports", () =>
  Effect.gen(function* () {
    const probe = (ports: readonly number[]) =>
      Effect.succeed(ports.find((port) => port !== 4000) ?? 0);
    const excluded = new Set([3773, 3774]);
    const fallback = yield* selectWslPort(4000, excluded, probe);
    assert.equal(fallback.port, 3776);
    assert.equal(fallback.source, "wsl");
    assert.equal((yield* selectWslPort(3775, excluded, probe)).source, "windows");
    assert.equal((yield* selectWslPort(65535, excluded, probe)).port, 65535);
    assert.equal((yield* selectWslPort(4000, excluded, () => Effect.succeed(0))).port, 0);
    assert.equal((yield* selectWslPort(4000, excluded, () => Effect.undefined)).port, 4000);
  }).pipe(
    Effect.provideService(NetService.NetService, {
      ...NetService.make(),
      canListenOnHost: (port) => Effect.succeed(port !== 3775),
    }),
  ),
);
