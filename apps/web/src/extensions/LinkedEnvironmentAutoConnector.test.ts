import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPeerProxyHost,
  pruneAttemptedIds,
  selectAutoConnectCandidates,
} from "./LinkedEnvironmentAutoConnector";

const hub = EnvironmentId.make("environment-hub");
const target = EnvironmentId.make("environment-target");
const other = EnvironmentId.make("environment-other");

const reachable = (environmentId: EnvironmentId) => ({
  environmentId,
  status: "reachable",
  access: "full-access",
});

const candidatesFor = (input: {
  readonly links: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly status: string;
    readonly access: string;
  }>;
  readonly existingEnvironments?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly phase: string;
    readonly enabled: boolean;
  }>;
  readonly attemptedIds?: ReadonlyArray<EnvironmentId>;
}) =>
  selectAutoConnectCandidates({
    primaryEnvironmentId: hub,
    links: input.links,
    existingEnvironments: input.existingEnvironments ?? [],
    attemptedIds: new Set<string>(input.attemptedIds ?? []),
  });

describe("selectAutoConnectCandidates", () => {
  it("keeps a link the Hub reaches at full access", () => {
    expect(candidatesFor({ links: [reachable(target)] })).toEqual([target]);
  });

  it("drops a link the Hub cannot reach", () => {
    expect(candidatesFor({ links: [{ ...reachable(target), status: "unreachable" }] })).toEqual([]);
  });

  it("drops an expired link", () => {
    expect(candidatesFor({ links: [{ ...reachable(target), status: "expired" }] })).toEqual([]);
  });

  it("drops a link below full access", () => {
    expect(candidatesFor({ links: [{ ...reachable(target), access: "read-only" }] })).toEqual([]);
  });

  it("drops the Hub itself", () => {
    expect(candidatesFor({ links: [reachable(hub)] })).toEqual([]);
  });

  it("drops a machine this client is already on", () => {
    expect(
      candidatesFor({
        links: [reachable(target)],
        existingEnvironments: [{ environmentId: target, phase: "connected", enabled: true }],
      }),
    ).toEqual([]);
  });

  it("drops a machine this client is already connecting to", () => {
    expect(
      candidatesFor({
        links: [reachable(target)],
        existingEnvironments: [{ environmentId: target, phase: "connecting", enabled: true }],
      }),
    ).toEqual([]);
  });

  it("keeps a machine this client is disconnected from", () => {
    expect(
      candidatesFor({
        links: [reachable(target)],
        existingEnvironments: [{ environmentId: target, phase: "disconnected", enabled: true }],
      }),
    ).toEqual([target]);
  });

  it("leaves a machine the user switched off or disconnected switched off", () => {
    expect(
      candidatesFor({
        links: [reachable(target)],
        existingEnvironments: [{ environmentId: target, phase: "available", enabled: false }],
      }),
    ).toEqual([]);
  });

  it("leaves a machine to the reconnector while it reconnects", () => {
    expect(
      candidatesFor({
        links: [reachable(target)],
        existingEnvironments: [{ environmentId: target, phase: "reconnecting", enabled: true }],
      }),
    ).toEqual([]);
  });

  it("leaves an offline machine alone instead of issuing a second pairing", () => {
    expect(
      candidatesFor({
        links: [reachable(target)],
        existingEnvironments: [{ environmentId: target, phase: "offline", enabled: true }],
      }),
    ).toEqual([]);
  });

  it("drops a machine this page already tried", () => {
    expect(candidatesFor({ links: [reachable(target)], attemptedIds: [target] })).toEqual([]);
  });

  it("keeps one entry per machine, in the order the links give", () => {
    expect(
      candidatesFor({ links: [reachable(target), reachable(other), reachable(target)] }),
    ).toEqual([target, other]);
  });
});

describe("buildPeerProxyHost", () => {
  it("mounts a machine under the Hub origin", () => {
    expect(buildPeerProxyHost("https://hub.example.com", target)).toBe(
      "https://hub.example.com/proxy/env/environment-target/",
    );
  });

  it("keeps one slash between the origin and the mount", () => {
    expect(buildPeerProxyHost("http://localhost:3000/", target)).toBe(
      "http://localhost:3000/proxy/env/environment-target/",
    );
    expect(buildPeerProxyHost("http://localhost:3000///", target)).toBe(
      "http://localhost:3000/proxy/env/environment-target/",
    );
  });

  it("encodes the environment id", () => {
    expect(buildPeerProxyHost("https://hub.example.com", EnvironmentId.make("a b/c"))).toBe(
      "https://hub.example.com/proxy/env/a%20b%2Fc/",
    );
  });
});

describe("pruneAttemptedIds", () => {
  const prune = (input: {
    readonly attempted: ReadonlyArray<EnvironmentId>;
    readonly links?: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly status: string;
      readonly access: string;
    }>;
    readonly existingEnvironments?: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly phase: string;
      readonly enabled: boolean;
    }>;
  }) =>
    [
      ...pruneAttemptedIds({
        attemptedIds: new Set<string>(input.attempted),
        links: input.links ?? [],
        existingEnvironments: input.existingEnvironments ?? [],
      }),
    ].sort();

  it("keeps an attempt on a machine that is still reachable and disconnected", () => {
    expect(prune({ attempted: [target], links: [reachable(target)] })).toEqual([target]);
  });

  it("forgets an attempt once the machine connects, so a later disconnect may pair again", () => {
    expect(
      prune({
        attempted: [target],
        links: [reachable(target)],
        existingEnvironments: [{ environmentId: target, phase: "connected", enabled: true }],
      }),
    ).toEqual([]);
  });

  it("forgets an attempt on a machine that dropped out of the reachable list", () => {
    expect(
      prune({
        attempted: [target],
        links: [{ ...reachable(target), status: "unreachable" }],
      }),
    ).toEqual([]);
  });

  it("keeps an attempt that is still connecting", () => {
    expect(
      prune({
        attempted: [target],
        links: [reachable(target)],
        existingEnvironments: [{ environmentId: target, phase: "connecting", enabled: true }],
      }),
    ).toEqual([target]);
  });
});
