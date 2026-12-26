import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { mSource, type M } from "gt-react";

import { __resetHubProxyProbeForTests, type SshHostSummary } from "./hubProfileSync";
import {
  formatSshHostMentionReplacement,
  invalidateSshHostsCache,
  listQuickInsertEnvironments,
  loadSshHosts,
  matchComposerSshHostItems,
} from "./sshComposerMentions";

const host = (overrides: Partial<SshHostSummary> & { readonly id: string }): SshHostSummary => ({
  label: overrides.id,
  host: `${overrides.id}.example.internal`,
  port: 22,
  username: "deploy",
  authType: "password",
  hasPassword: true,
  hasPrivateKey: false,
  hasPassphrase: false,
  permissionMode: "standard",
  ...overrides,
});

const bastion = host({ id: "bastion", label: "Bastion", host: "10.0.0.1", username: "ops" });
const prodDb = host({
  id: "prod-db",
  label: "Production database",
  host: "10.0.0.5",
  username: "postgres",
  permissionMode: "read-only",
  jumpHostId: "bastion",
});
const staging = host({
  id: "staging",
  label: "Staging",
  host: "staging.example.internal",
  port: 2222,
  permissionMode: "full",
});
const cache = host({ id: "prod-cache", label: "Cache", host: "10.0.0.9" });
const hosts = [bastion, prodDb, staging, cache];

const idsOf = (query: string) => matchComposerSshHostItems(hosts, query).map((item) => item.hostId);

describe("matchComposerSshHostItems", () => {
  it("leaves a bare @ to the stock file picker", () => {
    expect(matchComposerSshHostItems(hosts, "")).toEqual([]);
    expect(matchComposerSshHostItems(hosts, "@")).toEqual([]);
    expect(matchComposerSshHostItems(hosts, "   ")).toEqual([]);
  });

  it("lists every host for @ssh, with SSH, its permission and its jump host", () => {
    const items = matchComposerSshHostItems(hosts, "@ssh");
    expect(items.map((item) => item.hostId)).toEqual([
      "bastion",
      "prod-db",
      "staging",
      "prod-cache",
    ]);
    const database = items.find((item) => item.hostId === "prod-db");
    expect(database).toEqual({
      id: "ssh-host:prod-db",
      type: "ssh-host",
      hostId: "prod-db",
      permissionMode: "read-only",
      jumpHostLabel: "Bastion",
      label: "Production database (@ssh:prod-db)",
      description: "SSH · Jump: Bastion · Read-only · postgres@10.0.0.5",
    });
    expect(items.find((item) => item.hostId === "staging")?.description).toBe(
      "SSH · Full · deploy@staging.example.internal:2222",
    );
  });

  it("matches the same host through a bare, ssh: or @ prefixed query", () => {
    expect(idsOf("prod")).toEqual(["prod-db", "prod-cache"]);
    expect(idsOf("@prod")).toEqual(["prod-db", "prod-cache"]);
    expect(idsOf("ssh:prod")).toEqual(["prod-db", "prod-cache"]);
    expect(idsOf("@ssh:prod")).toEqual(["prod-db", "prod-cache"]);
    expect(idsOf("@ssh:prod-db")).toEqual(["prod-db"]);
  });

  it("keeps every host reachable from @ssh alone", () => {
    expect(idsOf("@ssh")).toEqual(["bastion", "prod-db", "staging", "prod-cache"]);
    expect(idsOf("ssh")).toEqual(["bastion", "prod-db", "staging", "prod-cache"]);
    expect(idsOf("@ssh:")).toEqual(["bastion", "prod-db", "staging", "prod-cache"]);
  });

  it("does not let a one-letter query ride the ssh label into the file picker", () => {
    const opaque = [
      host({ id: "alpha", label: "Alpha", host: "alpha.example.internal", username: "root" }),
      host({ id: "beta", label: "Beta", host: "beta.example.internal", username: "root" }),
    ];
    expect(matchComposerSshHostItems(opaque, "s")).toEqual([]);
    expect(matchComposerSshHostItems(opaque, "@s")).toEqual([]);
    expect(matchComposerSshHostItems(hosts, "@scripts/")).toEqual([]);
    expect(matchComposerSshHostItems(hosts, "@src/")).toEqual([]);
    expect(idsOf("@ss")).toEqual(["bastion", "prod-db", "staging", "prod-cache"]);
  });

  it("caps the list at eight rows", () => {
    const many = Array.from({ length: 10 }, (_, index) => host({ id: `host-${index}` }));
    expect(matchComposerSshHostItems(many, "@ssh")).toHaveLength(8);
  });

  it("matches a host address and a username", () => {
    expect(idsOf("10.0.0.5")).toEqual(["prod-db"]);
    expect(idsOf("postgres")).toEqual(["prod-db"]);
  });

  it("matches a tag without exposing anything else", () => {
    const tagged = { ...host({ id: "tagged" }), tags: ["production", "eu-west"] };
    const items = matchComposerSshHostItems([tagged], "eu-west");
    expect(items.map((item) => item.hostId)).toEqual(["tagged"]);
    expect(items[0]?.description).toBe("SSH · Standard · deploy@tagged.example.internal");
  });

  it("ranks a prefix match above a containing one", () => {
    expect(idsOf("prod")).toEqual(["prod-db", "prod-cache"]);
    expect(idsOf("cache")).toEqual(["prod-cache"]);
    expect(idsOf("roduction")).toEqual(["prod-db"]);
    expect(idsOf("nothing-here")).toEqual([]);
  });

  it("never leaks credentials into the label or description", () => {
    const secret = host({
      id: "secret-holder",
      label: "Secret holder",
      privateKeyPath: "/home/deploy/.ssh/id_ed25519",
      description: "token hunter2",
      hasPrivateKey: true,
      hasPassphrase: true,
      hasPassword: false,
      authType: "private-key",
    });
    const serialized = JSON.stringify(matchComposerSshHostItems([secret], "@ssh"));
    expect(serialized).not.toContain("id_ed25519");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toMatch(/password|passphrase|private.?key/iu);
  });
});

describe("formatSshHostMentionReplacement", () => {
  it("writes the mention the broker resolves", () => {
    expect(formatSshHostMentionReplacement(matchComposerSshHostItems(hosts, "prod-db")[0]!)).toBe(
      "@ssh:prod-db ",
    );
  });
});

describe("loadSshHosts cache", () => {
  afterEach(() => {
    invalidateSshHostsCache();
    __resetHubProxyProbeForTests();
    vi.unstubAllGlobals();
  });

  it("drops an answer that was already in flight when the hosts were invalidated", async () => {
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:3773" } });
    let started = (): void => undefined;
    const hostsRequestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let reply = (response: Response): void => void response;
    const staleReply = new Promise<Response>((resolve) => {
      reply = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ enabled: true }))
      .mockImplementationOnce(() => {
        started();
        return staleReply;
      })
      .mockResolvedValueOnce(
        Response.json({
          enabled: true,
          hosts: [host({ id: "fresh", label: "Fresh host" })],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const pending = loadSshHosts();
    await hostsRequestStarted;
    // A settings edit lands while the first list is still in flight.
    invalidateSshHostsCache();
    reply(Response.json({ enabled: true, hosts: [host({ id: "stale" })] }));
    await pending;

    await expect(loadSshHosts()).resolves.toEqual([host({ id: "fresh", label: "Fresh host" })]);
    // The in-flight answer never reached the cache, so the next caller asked the broker again.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("serves the cached list until the next invalidation", async () => {
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:3773" } });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ enabled: true }))
      .mockResolvedValueOnce(Response.json({ enabled: true, hosts: [host({ id: "first" })] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(loadSshHosts()).resolves.toHaveLength(1);
    await expect(loadSshHosts()).resolves.toEqual([host({ id: "first" })]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

const sourceText = (message: unknown, values?: Record<string, unknown>): string =>
  mSource(message as string, values);

/** A stand-in catalog: the source text with the three labels and the jump prefix swapped. */
const zhText = (english: string): string =>
  english
    .replace("Jump:", "跳板机：")
    .replace("Read-only", "只读")
    .replace("Full", "完全访问")
    .replace("Standard", "标准");

const zhResolver = (message: unknown, values?: Record<string, unknown>): string =>
  zhText(sourceText(message, values));

// gt-react's resolver returns T itself for a null message, which a stand-in catalog cannot type.
const zhM = zhResolver as unknown as M;

describe("matchComposerSshHostItems translations", () => {
  it("describes each host with the resolver it is given", () => {
    expect(matchComposerSshHostItems(hosts, "prod-db", zhM)[0]?.description).toBe(
      "SSH · 跳板机： Bastion · 只读 · postgres@10.0.0.5",
    );
    expect(matchComposerSshHostItems(hosts, "staging", zhM)[0]?.description).toBe(
      "SSH · 完全访问 · deploy@staging.example.internal:2222",
    );
    expect(matchComposerSshHostItems(hosts, "cache", zhM)[0]?.description).toBe(
      "SSH · 标准 · deploy@10.0.0.9",
    );
  });

  it("keeps the English source when no resolver is passed", () => {
    expect(matchComposerSshHostItems(hosts, "prod-db")[0]?.description).toBe(
      "SSH · Jump: Bastion · Read-only · postgres@10.0.0.5",
    );
  });
});

describe("listQuickInsertEnvironments", () => {
  const localId = EnvironmentId.make("env-local");
  const macId = EnvironmentId.make("env-mac");
  const linuxId = EnvironmentId.make("env-linux");

  const baseInput = {
    currentEnvironmentId: localId,
    environments: [
      { environmentId: localId, label: "This machine" },
      { environmentId: macId, label: "prod-mac" },
    ],
    linkedEnvironments: new Map<EnvironmentId, string>([
      [macId, "prod-mac-alias"],
      [linuxId, "home-linux"],
    ]),
    machines: new Map([[macId, "mac-mini" as const]]),
    connectedEnvironmentIds: new Set([macId]),
    addedEnvironmentIds: new Set([macId]),
    query: "",
  };

  it("excludes the active environment and deduplicates paired entries before linked ones", () => {
    expect(listQuickInsertEnvironments(baseInput)).toEqual([
      {
        environmentId: macId,
        label: "prod-mac",
        machine: "mac-mini",
        connected: true,
        added: true,
      },
      {
        environmentId: linuxId,
        label: "home-linux",
        machine: "server",
        connected: false,
        added: false,
      },
    ]);
  });

  it("filters by label or environment id case-insensitively", () => {
    expect(
      listQuickInsertEnvironments({ ...baseInput, query: "HOME" }).map((item) => item.label),
    ).toEqual(["home-linux"]);
    expect(
      listQuickInsertEnvironments({ ...baseInput, query: "ENV-MAC" }).map((item) => item.label),
    ).toEqual(["prod-mac"]);
    expect(listQuickInsertEnvironments({ ...baseInput, query: "missing" })).toEqual([]);
  });
});
