import { describe, expect, it } from "vite-plus/test";
import { mSource, type M } from "gt-react";

import type { SshHostSummary } from "./hubProfileSync";
import { formatSshHostMentionReplacement, matchComposerSshHostItems } from "./sshComposerMentions";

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
  it("lists every host for an empty query, with SSH, its permission and its jump host", () => {
    const items = matchComposerSshHostItems(hosts, "");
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
    const serialized = JSON.stringify(matchComposerSshHostItems([secret], ""));
    expect(serialized).not.toContain("id_ed25519");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toMatch(/password|passphrase|private.?key/iu);
  });
});

describe("formatSshHostMentionReplacement", () => {
  it("writes the mention the broker resolves", () => {
    expect(formatSshHostMentionReplacement("prod-db")).toBe("@ssh:prod-db ");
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
