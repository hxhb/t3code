import {
  ClientServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
} from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetHubProxyProbeForTests,
  __resetSshMcpSyncBookmarkMemoryForTests,
  applyLocalThemeState,
  changedClientSettingsPatch,
  claimSshMcpAttempt,
  sshMcpSummary,
  fetchSshMcpProvision,
  deriveDefaultMcpEndpoint,
  defaultHubSshMcpEndpoint,
  deriveSshHostAlias,
  extractSharedClientSettings,
  extractSharedServerSettings,
  filterHubServerPatchForEnvironment,
  HUB_LOCAL_ONLY_CLIENT_SETTING_KEYS,
  HUB_LOCAL_ONLY_SERVER_SETTING_KEYS,
  HUB_SHARED_SERVER_SETTING_KEYS,
  HUB_SSH_MCP_SERVER_NAME,
  HUB_SSH_MCP_SYNC_STORAGE_KEY,
  inspectEnvironmentSshMcpStatus,
  sshMcpProvisionApplied,
  summarizeSshMcpSync,
  isLoopbackUrl,
  onlyChangedSharedSettings,
  planSshMcpProvisionPatch,
  probeHubProxyEnabled,
  probeHubProxyEnabledWithRetry,
  putHubProfileWithConflictRetry,
  readLocalThemeState,
  readHubProfileSyncState,
  readSshMcpBookmarkSnapshot,
  readSshMcpSyncState,
  resolveEffectiveSshMcpEndpoint,
  sanitizeMcpServersForSync,
  sharedSettingsMatch,
  THEME_STORAGE_KEYS,
  writeHubProfileSyncState,
  writeSshMcpSyncBookmark,
  type KeyValueStorage,
} from "./hubProfileSync";

class MemoryStorage implements KeyValueStorage {
  private readonly values = new Map<string, string>();
  failWrites = false;

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("QuotaExceededError");
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const codexInstance = ProviderInstanceId.make("codex");
const HUB_TEST_SSH_URL = "https://hub.example.com/proxy/hub/ssh/mcp";

/** A realistic machine with every shared key set, one secret-bearing MCP server and real Durations. */
const sharedEverything = (): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  idleCompaction: "onReturn",
  favorites: [{ provider: codexInstance, model: "gpt-5" }],
  providerModelPreferences: {
    [codexInstance]: { hiddenModels: ["o3"], modelOrder: ["gpt-5"] },
  },
  backgroundActivity: {
    ...DEFAULT_SERVER_SETTINGS.backgroundActivity,
    overrides: {
      ...DEFAULT_SERVER_SETTINGS.backgroundActivity.overrides,
      automaticGitFetchInterval: Duration.minutes(5),
      providerHealthRefreshInterval: Duration.seconds(30),
    },
  },
  textGenerationModelSelection: { instanceId: codexInstance, model: "gpt-5" },
  defaultModelSelection: { instanceId: codexInstance, model: "gpt-5" },
  fallbackModelSelection: { instanceId: codexInstance, model: "gpt-5-mini" },
  speechPostProcessingModelSelection: { instanceId: codexInstance, model: "gpt-5" },
  sourceControlWriterModelSelection: { instanceId: codexInstance, model: "gpt-5" },
  reviewGuideModelSelection: { instanceId: codexInstance, model: "gpt-5" },
  mcpServers: {
    [HUB_SSH_MCP_SERVER_NAME]: {
      enabled: true,
      transport: {
        type: "http",
        url: HUB_TEST_SSH_URL,
        headers: [{ name: "Authorization", value: "Bearer hub", sensitive: true }],
      },
    },
    docs: {
      enabled: true,
      transport: {
        type: "http",
        url: "https://mcp.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer docs", sensitive: true }],
      },
    },
  },
});

const settingsWithLocalOnlyState = {
  responseStreamingMode: "paragraph",
  defaultAutoPull: true,
  favorites: [{ provider: "codex", model: "gpt-5" }],
  environmentName: "pve-hub",
  environmentIcon: "server",
  worktreesDirectory: "/mnt/w/projects/.worktrees",
  previousWorktreesDirectories: ["/home/t3/worktrees"],
  deviceHosts: [{ id: "iphone" }],
  easDeviceHosts: [{ id: "expo" }],
  simlockDeviceHosts: [],
  providerInstances: { codex: { driver: "codex" } },
  cloudSpeechCredentials: { openai: "sk-live-secret" },
  projectSettingsOverrides: { project: { defaultAutoPull: true } },
  projectScriptOverrides: {},
  projectAutoPullOverrides: {},
  projectAgentBrowserAccessOverrides: {},
};

describe("extractSharedServerSettings", () => {
  it("keeps every whitelisted key", () => {
    const shared = extractSharedServerSettings(settingsWithLocalOnlyState);
    expect(shared).toEqual({
      responseStreamingMode: "paragraph",
      defaultAutoPull: true,
      favorites: [{ provider: "codex", model: "gpt-5" }],
    });
  });

  it("drops single-machine and secret fields", () => {
    const shared = extractSharedServerSettings(settingsWithLocalOnlyState);
    for (const key of [
      "environmentName",
      "environmentIcon",
      "worktreesDirectory",
      "previousWorktreesDirectories",
      "deviceHosts",
      "easDeviceHosts",
      "simlockDeviceHosts",
      "providerInstances",
      "cloudSpeechCredentials",
      "projectSettingsOverrides",
      "projectScriptOverrides",
      "projectAutoPullOverrides",
      "projectAgentBrowserAccessOverrides",
    ]) {
      expect([key, Object.hasOwn(shared, key)]).toEqual([key, false]);
    }
  });

  it("carries every shared key of a real settings object", () => {
    const shared = extractSharedServerSettings(sharedEverything());
    expect(Object.keys(shared).sort()).toEqual([...HUB_SHARED_SERVER_SETTING_KEYS].sort());
  });

  it("syncs the sanitized mcp servers only", () => {
    const shared = extractSharedServerSettings({
      mcpServers: {
        docs: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: [{ name: "X-Org", value: "t3" }],
          },
        },
      },
    });
    expect(shared).toEqual({
      mcpServers: {
        docs: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: [{ name: "X-Org", value: "t3" }],
          },
        },
      },
    });
  });
});

describe("sanitizeMcpServersForSync", () => {
  it("keeps non-sensitive values and variable references", () => {
    const sanitized = sanitizeMcpServersForSync({
      docs: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: [
            { name: "Authorization", value: "Bearer ${DOCS_TOKEN}", sensitive: false },
            { name: "X-Org", value: "t3", sensitive: false, valueRedacted: false },
          ],
        },
      },
    });
    expect(sanitized).toEqual({
      docs: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: [
            { name: "Authorization", value: "Bearer ${DOCS_TOKEN}", sensitive: false },
            { name: "X-Org", value: "t3", sensitive: false, valueRedacted: false },
          ],
        },
      },
    });
  });

  it("drops redacted secrets so a placeholder cannot overwrite another machine's token", () => {
    const sanitized = sanitizeMcpServersForSync({
      docs: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: [
            { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
            { name: "X-Org", value: "t3" },
          ],
          oauth: {
            clientId: "client",
            clientSecret: { value: "", sensitive: true, valueRedacted: true },
          },
        },
      },
      tools: {
        enabled: false,
        transport: {
          type: "stdio",
          command: "t3-mcp",
          args: [],
          env: [{ name: "API_KEY", value: "", sensitive: true, valueRedacted: true }],
        },
      },
    });
    expect(sanitized).toEqual({
      docs: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: [{ name: "X-Org", value: "t3" }],
          oauth: { clientId: "client" },
        },
      },
    });
  });

  it("keeps only remote http servers: a local command or loopback endpoint stays home", () => {
    const sanitized = sanitizeMcpServersForSync({
      local: {
        enabled: true,
        transport: { type: "stdio", command: "npx", args: ["-y", "server"], env: [] },
      },
      loopback: {
        enabled: true,
        transport: { type: "http", url: "http://127.0.0.1:3790/mcp", headers: [] },
      },
      localhost: {
        enabled: true,
        transport: { type: "http", url: "http://localhost:3773/proxy/hub/ssh/mcp", headers: [] },
      },
      ipv6: {
        enabled: true,
        transport: { type: "http", url: "http://[::1]:3790/mcp", headers: [] },
      },
      remote: {
        enabled: true,
        transport: { type: "http", url: "https://mcp.example.com/mcp", headers: [] },
      },
    });
    expect(Object.keys(sanitized)).toEqual(["remote"]);
  });

  it("returns nothing for a value that is not a server map", () => {
    expect(sanitizeMcpServersForSync(null)).toEqual({});
    expect(sanitizeMcpServersForSync(["docs"])).toEqual({});
  });
});

describe("changedClientSettingsPatch", () => {
  it("keeps only keys the profile changes and the client knows", () => {
    const patch = changedClientSettingsPatch(
      { wordWrap: false, zoomLevel: 3, futureClientSetting: "x" },
      { wordWrap: true, zoomLevel: 3 },
    );
    expect(patch).toEqual({ wordWrap: false });
  });

  it("returns nothing when the browser already matches", () => {
    expect(changedClientSettingsPatch({ wordWrap: true }, { wordWrap: true })).toEqual({});
  });

  it("never applies a device-local preference, even when the Hub holds another value", () => {
    expect(
      changedClientSettingsPatch(
        { voiceMicrophones: [{ id: "microphone" }], snapShotEnabled: true, wordWrap: false },
        { voiceMicrophones: [], snapShotEnabled: false, wordWrap: true },
      ),
    ).toEqual({ wordWrap: false });
  });

  it("drops a value this build cannot decode instead of persisting it", () => {
    expect(changedClientSettingsPatch({ wordWrap: "maybe", fontSizeInterface: 400 }, {})).toEqual(
      {},
    );
  });
});

describe("extractSharedClientSettings", () => {
  it("drops every device-local preference", () => {
    const shared = extractSharedClientSettings({
      wordWrap: false,
      voiceMicrophone: "default",
      voiceMicrophones: [],
      readAloud: "voice",
      onboardingCompletedAt: "2025-01-01T00:00:00.000Z",
      labsWarningAccepted: true,
      telemetryTier: "full",
      telemetryTierUpdatedAt: "2026-12-25T12:00:00.000Z",
      keepRunningInTray: true,
      confirmQuit: false,
      browserProfiles: [],
      browserDefaultProfileId: "default",
      snapShotEnabled: true,
      snapShotIncludeAccessibility: false,
      snapShotShortcut: "mod+shift+5",
      snapShotPlaySound: false,
      snapShotSound: "pop",
      snapShotFlash: false,
      snapShotAnimations: false,
    });
    expect(shared).toEqual({ wordWrap: false });
    for (const key of HUB_LOCAL_ONLY_CLIENT_SETTING_KEYS) {
      expect([key, Object.hasOwn(shared, key)]).toEqual([key, false]);
    }
  });

  it("keeps a value this build can decode and drops one it cannot", () => {
    expect(
      extractSharedClientSettings({
        wordWrap: "not-a-boolean",
        fontSizeInterface: 999,
        fontSizeCode: 13,
        futureClientSetting: "x",
      }),
    ).toEqual({ fontSizeCode: 13 });
  });
});

describe("sharedSettingsMatch", () => {
  it("ignores key order and value identity", () => {
    expect(sharedSettingsMatch({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
  });

  it("reports a missing or different key", () => {
    expect(sharedSettingsMatch({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sharedSettingsMatch({ a: 1 }, { a: 2 })).toBe(false);
  });
});

describe("filterHubServerPatchForEnvironment", () => {
  const targetSettings = { ...DEFAULT_SERVER_SETTINGS, providerInstances: {} };

  it("ignores device settings in imported profiles even when they are valid patch fields", () => {
    const profile = {
      defaultAutoPull: true,
      eagerMcpServers: ["local"],
      deleteOldToolCalls: true,
      telemetryTier: "full",
      telemetryTierUpdatedAt: "2026-12-25T12:00:00.000Z",
    };
    expect(filterHubServerPatchForEnvironment(profile, targetSettings)).toEqual({
      defaultAutoPull: true,
    });
  });

  it("drops a model selection whose provider the target machine does not have", () => {
    const patch = {
      responseStreamingMode: "turn",
      textGenerationModelSelection: { instanceId: "wsl-openai", model: "gpt-5" },
      defaultModelSelection: { instanceId: "wsl-openai", model: "gpt-5" },
    };
    expect(filterHubServerPatchForEnvironment(patch, targetSettings)).toEqual({
      responseStreamingMode: "turn",
    });
  });

  it("keeps a selection the target machine resolves and every other shared key", () => {
    const patch = {
      defaultAutoPull: true,
      fallbackModelSelection: { instanceId: "codex", model: "gpt-5" },
    };
    expect(filterHubServerPatchForEnvironment(patch, targetSettings)).toEqual(patch);
  });

  it("adds a new MCP server but never replaces one the machine already runs", () => {
    const target = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {},
      mcpServers: {
        docs: {
          enabled: true,
          transport: { type: "http" as const, url: "https://local.example.com/mcp", headers: [] },
        },
      },
    };
    const patch = {
      mcpServers: {
        docs: {
          enabled: true,
          transport: { type: "http", url: "https://hub.example.com/mcp", headers: [] },
        },
        "new-tools": {
          enabled: true,
          transport: { type: "http", url: "https://tools.example.com/mcp", headers: [] },
        },
      },
    };
    expect(filterHubServerPatchForEnvironment(patch, target)).toEqual({
      mcpServers: {
        "new-tools": {
          enabled: true,
          transport: { type: "http", url: "https://tools.example.com/mcp", headers: [] },
        },
      },
    });
  });

  it("keeps the patch whole when the target settings are unknown", () => {
    const patch = { textGenerationModelSelection: { instanceId: "wsl-openai", model: "gpt-5" } };
    expect(filterHubServerPatchForEnvironment(patch, null)).toEqual(patch);
  });
});

describe("theme storage", () => {
  it("replays custom themes before the theme that may name one", () => {
    expect(THEME_STORAGE_KEYS.indexOf("t3code:themes:v1")).toBeLessThan(
      THEME_STORAGE_KEYS.indexOf("t3code:theme"),
    );
  });

  it("reads every key useTheme listens on", () => {
    const storage = new MemoryStorage();
    storage.setItem("t3code:theme", "dark");
    storage.setItem("t3code:theme-halves:v1", '{"light":"sand","dark":null}');
    const theme = readLocalThemeState(storage);
    expect(theme["t3code:theme"]).toBe("dark");
    expect(theme["t3code:theme-halves:v1"]).toBe('{"light":"sand","dark":null}');
    expect(theme["t3code:theme-follow-system"]).toBeNull();
    expect(theme["t3code:theme-appearance-mode"]).toBeNull();
    expect(theme["t3code:themes:v1"]).toBeNull();
    expect(Object.keys(theme).sort()).toEqual([...THEME_STORAGE_KEYS].sort());
  });

  it("writes only the keys that changed", () => {
    const storage = new MemoryStorage();
    storage.setItem("t3code:theme", "dark");
    const changed = applyLocalThemeState(
      { "t3code:theme": "dark", "t3code:theme-follow-system": "false" },
      storage,
    );
    expect(changed).toEqual(["t3code:theme-follow-system"]);
    expect(storage.getItem("t3code:theme")).toBe("dark");
    expect(storage.getItem("t3code:theme-follow-system")).toBe("false");
  });

  it("removes a key the Hub cleared", () => {
    const storage = new MemoryStorage();
    storage.setItem("t3code:themes:v1", "{}");
    const changed = applyLocalThemeState({ "t3code:themes:v1": null }, storage);
    expect(changed).toEqual(["t3code:themes:v1"]);
    expect(storage.getItem("t3code:themes:v1")).toBeNull();
  });

  it("leaves keys the profile does not mention alone", () => {
    const storage = new MemoryStorage();
    storage.setItem("t3code:theme", "dark");
    const changed = applyLocalThemeState({ "t3code:theme-appearance-mode": "light" }, storage);
    expect(changed).toEqual(["t3code:theme-appearance-mode"]);
    expect(storage.getItem("t3code:theme")).toBe("dark");
  });
});

describe("hub profile sync state", () => {
  it("defaults to auto sync and no revision", () => {
    expect(readHubProfileSyncState(new MemoryStorage())).toEqual({
      autoSync: true,
      lastSyncedRevision: 0,
    });
  });

  it("round-trips the bookmark", () => {
    const storage = new MemoryStorage();
    writeHubProfileSyncState({ autoSync: false, lastSyncedRevision: 7 }, storage);
    expect(readHubProfileSyncState(storage)).toEqual({ autoSync: false, lastSyncedRevision: 7 });
  });
});

describe("probeHubProxyEnabled", () => {
  afterEach(() => {
    __resetHubProxyProbeForTests();
    vi.unstubAllGlobals();
  });

  it("asks again after a 401 instead of caching the signed-out answer", async () => {
    const responses = [new Response(null, { status: 401 }), Response.json({ enabled: true })];
    const fetchMock = vi.fn(async () => responses.shift() ?? new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:3773" } });

    await expect(probeHubProxyEnabled()).resolves.toBe(false);
    await expect(probeHubProxyEnabled()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses only the Windows primary bearer session and keeps the WSL MCP URL local", async () => {
    const bridge = {
      getClientPlatform: () => "win32",
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBearerToken: async () => "test-session",
      getLocalEnvironmentBootstraps: () => [
        { id: "secondary", httpBaseUrl: "http://127.0.0.1:4001" },
        { id: "primary", httpBaseUrl: "http://172.24.0.3:4000" },
      ],
    };
    const request = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ enabled: true, hosts: [] }),
    );
    vi.stubGlobal("fetch", request);
    const desktop = await import("./hubProfileSync");
    vi.stubGlobal("window", { desktopBridge: bridge });
    expect(desktop.hubExtensionsActiveHere()).toBe(false);
    expect(await desktop.probeHubProxyEnabled()).toBe(true);
    await desktop.listSshHosts();
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "http://172.24.0.3:4000/proxy/hub/ssh/_enabled",
      "http://172.24.0.3:4000/proxy/hub/ssh/hosts",
    ]);
    for (const [, init] of request.mock.calls) {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-session");
      expect(init.credentials).toBe("omit");
      expect(init.redirect).toBe("error");
    }
    expect(desktop.defaultHubSshMcpEndpoint()).toBe("http://127.0.0.1:4000/proxy/hub/ssh/mcp");
    bridge.getLocalEnvironmentEnabled = () => false;
    await expect(desktop.listSshHosts()).rejects.toThrow("unavailable");
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("putHubProfileWithConflictRetry", () => {
  const remoteProfile = {
    schemaVersion: 1 as const,
    revision: 4,
    updatedAt: "2026-01-02T03:04:05.000Z",
    clientSettings: null,
    theme: {},
    sharedServerSettings: null,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rebases on the revision the conflict carries", async () => {
    const bodies: Array<string> = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(typeof init?.body === "string" ? init.body : "");
      return bodies.length === 1
        ? Response.json(
            { error: "Profile has been updated by another client.", profile: remoteProfile },
            { status: 409 },
          )
        : Response.json({ exists: true, profile: { ...remoteProfile, revision: 5 } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await putHubProfileWithConflictRetry({
      clientSettings: { wordWrap: false },
      theme: {},
      sharedServerSettings: null,
      expectedRevision: 3,
    });

    expect(response.profile?.revision).toBe(5);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(bodies[1] ?? "{}")).toMatchObject({
      clientSettings: { wordWrap: false },
      expectedRevision: 4,
    });
  });

  it("rethrows an error that carries no profile", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "The Hub is busy." }, { status: 500 })),
    );

    await expect(
      putHubProfileWithConflictRetry({ clientSettings: {}, theme: {}, sharedServerSettings: null }),
    ).rejects.toMatchObject({ status: 500, message: "The Hub is busy." });
  });
});

describe("deriveDefaultMcpEndpoint", () => {
  it("appends /mcp to the trimmed broker URL", () => {
    expect(deriveDefaultMcpEndpoint("http://127.0.0.1:3790")).toBe("http://127.0.0.1:3790/mcp");
    expect(deriveDefaultMcpEndpoint("  http://10.0.0.2:3790/  ")).toBe("http://10.0.0.2:3790/mcp");
  });

  it("falls back to the default broker when the field is empty", () => {
    expect(deriveDefaultMcpEndpoint("")).toBe("http://127.0.0.1:3790/mcp");
    expect(deriveDefaultMcpEndpoint("   ")).toBe("http://127.0.0.1:3790/mcp");
  });
});

describe("defaultHubSshMcpEndpoint", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("puts the Hub's SSH proxy path on the origin it is given", () => {
    expect(defaultHubSshMcpEndpoint("https://t3.apps.imzlp.com")).toBe(
      "https://t3.apps.imzlp.com/proxy/hub/ssh/mcp",
    );
    expect(defaultHubSshMcpEndpoint("http://192.168.1.20:3773")).toBe(
      "http://192.168.1.20:3773/proxy/hub/ssh/mcp",
    );
  });

  it("drops a trailing slash instead of doubling it", () => {
    expect(defaultHubSshMcpEndpoint("https://t3.apps.imzlp.com/")).toBe(
      "https://t3.apps.imzlp.com/proxy/hub/ssh/mcp",
    );
    expect(defaultHubSshMcpEndpoint("  http://192.168.1.20:3773/  ")).toBe(
      "http://192.168.1.20:3773/proxy/hub/ssh/mcp",
    );
  });

  it("uses the page's own origin when none is passed", () => {
    vi.stubGlobal("window", { location: { origin: "https://t3.apps.imzlp.com" } });
    expect(defaultHubSshMcpEndpoint()).toBe("https://t3.apps.imzlp.com/proxy/hub/ssh/mcp");
  });

  it("falls back to the local broker's own /mcp without an http origin", () => {
    vi.stubGlobal("window", undefined);
    expect(defaultHubSshMcpEndpoint()).toBe("http://127.0.0.1:3790/mcp");
    expect(defaultHubSshMcpEndpoint("")).toBe("http://127.0.0.1:3790/mcp");
    expect(defaultHubSshMcpEndpoint("file:///srv/t3")).toBe("http://127.0.0.1:3790/mcp");
    expect(defaultHubSshMcpEndpoint("not a url")).toBe("http://127.0.0.1:3790/mcp");
  });
});

describe("deriveSshHostAlias", () => {
  it("lowercases and joins words with a dash", () => {
    expect(deriveSshHostAlias("Build Box")).toBe("build-box");
    expect(deriveSshHostAlias("  Prod DB (eu-west)  ")).toBe("prod-db-eu-west");
  });

  it("keeps dots, dashes and underscores that are aliases already", () => {
    expect(deriveSshHostAlias("10.0.0.12")).toBe("10.0.0.12");
    expect(deriveSshHostAlias("host.example.com.")).toBe("host.example.com");
    expect(deriveSshHostAlias("deploy@10.0.0.12")).toBe("deploy-10.0.0.12");
  });

  it("starts on a letter or digit, or answers nothing", () => {
    expect(deriveSshHostAlias("_private")).toBe("private");
    expect(deriveSshHostAlias("!!!")).toBe("");
    expect(deriveSshHostAlias("   ")).toBe("");
  });

  it("never exceeds 64 characters and drops a separator the cut left behind", () => {
    expect(deriveSshHostAlias("a".repeat(70))).toBe("a".repeat(64));
    expect(deriveSshHostAlias(`${"a".repeat(63)} b`)).toBe("a".repeat(63));
  });
});

const SSH_TARGET_URL = "https://hub.example.com/proxy/hub/ssh/mcp";
const SSH_TOKEN = "mcp-token-value";
const SSH_TOKEN_FINGERPRINT = "abc123def456";

const settingsWithMcpServers = (mcpServers: Record<string, unknown>): ServerSettings =>
  ({ ...DEFAULT_SERVER_SETTINGS, mcpServers }) as unknown as ServerSettings;

describe("sanitizeMcpServersForSync and t3-ssh", () => {
  const hubSshServer = {
    enabled: true,
    transport: {
      type: "http",
      url: SSH_TARGET_URL,
      headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    },
  };

  it("never carries the Hub's own t3-ssh server into a shared profile", () => {
    const sanitized = sanitizeMcpServersForSync({
      [HUB_SSH_MCP_SERVER_NAME]: hubSshServer,
      docs: {
        enabled: true,
        transport: { type: "http", url: "https://mcp.example.com/mcp", headers: [] },
      },
    });
    expect(Object.keys(sanitized)).toEqual(["docs"]);
  });

  it("drops t3-ssh from the shared settings even when it is the only server", () => {
    expect(
      extractSharedServerSettings({ mcpServers: { [HUB_SSH_MCP_SERVER_NAME]: hubSshServer } })
        .mcpServers,
    ).toBeUndefined();
  });

  it("never adds t3-ssh to a machine through the profile, even when the machine lacks it", () => {
    const target = settingsWithMcpServers({});
    const patch = {
      mcpServers: {
        [HUB_SSH_MCP_SERVER_NAME]: hubSshServer,
        "new-tools": {
          enabled: true,
          transport: {
            type: "http",
            url: "https://tools.example.com/mcp",
            headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      },
    };
    expect(filterHubServerPatchForEnvironment(patch, target)).toEqual({
      mcpServers: {
        "new-tools": {
          enabled: true,
          transport: { type: "http", url: "https://tools.example.com/mcp", headers: [] },
        },
      },
    });
  });
});

describe("planSshMcpProvisionPatch", () => {
  it("creates the server enabled, with a sensitive Authorization header", () => {
    const plan = planSshMcpProvisionPatch({
      targetSettings: settingsWithMcpServers({}),
      serverName: HUB_SSH_MCP_SERVER_NAME,
      targetUrl: SSH_TARGET_URL,
      mcpToken: SSH_TOKEN,
      tokenFingerprint: SSH_TOKEN_FINGERPRINT,
      lastSynced: undefined,
    });
    expect(plan).toEqual({
      action: "create",
      serverName: "t3-ssh",
      patch: {
        mcpServers: {
          "t3-ssh": {
            enabled: true,
            transport: {
              type: "http",
              url: SSH_TARGET_URL,
              headers: [{ name: "Authorization", value: "Bearer " + SSH_TOKEN, sensitive: true }],
            },
          },
        },
      },
    });
  });

  it("reports up to date when the URL, a stored token and the bookmark all match", () => {
    const targetSettings = settingsWithMcpServers({
      "t3-ssh": {
        enabled: true,
        transport: {
          type: "http",
          url: SSH_TARGET_URL,
          headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
        },
      },
    });
    expect(
      planSshMcpProvisionPatch({
        targetSettings,
        serverName: HUB_SSH_MCP_SERVER_NAME,
        targetUrl: SSH_TARGET_URL,
        mcpToken: SSH_TOKEN,
        tokenFingerprint: SSH_TOKEN_FINGERPRINT,
        lastSynced: { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT },
      }),
    ).toEqual({ action: "up-to-date" });
  });

  it("updates a server that lost its Authorization header, keeping its off state and other headers", () => {
    const targetSettings = settingsWithMcpServers({
      "t3-ssh": {
        enabled: false,
        transport: {
          type: "http",
          url: SSH_TARGET_URL,
          headers: [{ name: "X-Org", value: "t3" }],
        },
      },
    });
    expect(
      planSshMcpProvisionPatch({
        targetSettings,
        serverName: HUB_SSH_MCP_SERVER_NAME,
        targetUrl: SSH_TARGET_URL,
        mcpToken: SSH_TOKEN,
        tokenFingerprint: SSH_TOKEN_FINGERPRINT,
        lastSynced: { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT },
      }),
    ).toEqual({
      action: "update",
      serverName: "t3-ssh",
      patch: {
        mcpServers: {
          "t3-ssh": {
            enabled: false,
            transport: {
              type: "http",
              url: SSH_TARGET_URL,
              headers: [
                { name: "X-Org", value: "t3" },
                { name: "Authorization", value: "Bearer " + SSH_TOKEN, sensitive: true },
              ],
            },
          },
        },
      },
    });
  });

  it("rewrites a stale URL and replaces any previous Authorization header", () => {
    const targetSettings = settingsWithMcpServers({
      "t3-ssh": {
        enabled: true,
        transport: {
          type: "http",
          url: "https://old.example.com/proxy/hub/ssh/mcp",
          headers: [
            { name: "authorization", value: "", sensitive: true, valueRedacted: true },
            { name: "X-Org", value: "t3" },
          ],
        },
      },
    });
    const plan = planSshMcpProvisionPatch({
      targetSettings,
      serverName: HUB_SSH_MCP_SERVER_NAME,
      targetUrl: SSH_TARGET_URL,
      mcpToken: SSH_TOKEN,
      tokenFingerprint: SSH_TOKEN_FINGERPRINT,
      lastSynced: {
        url: "https://old.example.com/proxy/hub/ssh/mcp",
        tokenFingerprint: "000000000000",
      },
    });
    expect(plan).toEqual({
      action: "update",
      serverName: "t3-ssh",
      patch: {
        mcpServers: {
          "t3-ssh": {
            enabled: true,
            transport: {
              type: "http",
              url: SSH_TARGET_URL,
              headers: [
                { name: "X-Org", value: "t3" },
                { name: "Authorization", value: "Bearer " + SSH_TOKEN, sensitive: true },
              ],
            },
          },
        },
      },
    });
  });

  it("updates a machine whose bookmark has an older token fingerprint", () => {
    const targetSettings = settingsWithMcpServers({
      "t3-ssh": {
        enabled: true,
        transport: {
          type: "http",
          url: SSH_TARGET_URL,
          headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
        },
      },
    });
    expect(
      planSshMcpProvisionPatch({
        targetSettings,
        serverName: HUB_SSH_MCP_SERVER_NAME,
        targetUrl: SSH_TARGET_URL,
        mcpToken: SSH_TOKEN,
        tokenFingerprint: SSH_TOKEN_FINGERPRINT,
        lastSynced: { url: SSH_TARGET_URL, tokenFingerprint: "000000000000" },
      }),
    ).toMatchObject({ action: "update" });
  });

  it("never touches a same-name stdio server", () => {
    const targetSettings = settingsWithMcpServers({
      "t3-ssh": {
        enabled: true,
        transport: { type: "stdio", command: "my-ssh", args: [], env: [] },
      },
    });
    expect(
      planSshMcpProvisionPatch({
        targetSettings,
        serverName: HUB_SSH_MCP_SERVER_NAME,
        targetUrl: SSH_TARGET_URL,
        mcpToken: SSH_TOKEN,
        tokenFingerprint: SSH_TOKEN_FINGERPRINT,
        lastSynced: undefined,
      }),
    ).toEqual({ action: "skip", reason: "non-http-conflict" });
  });

  it("refreshes an up-to-date machine when forced", () => {
    const targetSettings = settingsWithMcpServers({
      "t3-ssh": {
        enabled: true,
        transport: {
          type: "http",
          url: SSH_TARGET_URL,
          headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
        },
      },
    });
    expect(
      planSshMcpProvisionPatch({
        targetSettings,
        serverName: HUB_SSH_MCP_SERVER_NAME,
        targetUrl: SSH_TARGET_URL,
        mcpToken: SSH_TOKEN,
        tokenFingerprint: SSH_TOKEN_FINGERPRINT,
        lastSynced: { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT },
        force: true,
      }),
    ).toEqual({
      action: "update",
      serverName: "t3-ssh",
      patch: {
        mcpServers: {
          "t3-ssh": {
            enabled: true,
            transport: {
              type: "http",
              url: SSH_TARGET_URL,
              headers: [{ name: "Authorization", value: "Bearer " + SSH_TOKEN, sensitive: true }],
            },
          },
        },
      },
    });
  });

  it("only accepts a result that contains the redacted server it planned", () => {
    const plan = planSshMcpProvisionPatch({
      targetSettings: settingsWithMcpServers({}),
      serverName: HUB_SSH_MCP_SERVER_NAME,
      targetUrl: SSH_TARGET_URL,
      mcpToken: SSH_TOKEN,
      tokenFingerprint: SSH_TOKEN_FINGERPRINT,
      lastSynced: undefined,
    });
    if (plan.action !== "create" && plan.action !== "update") {
      throw new Error("expected a write plan");
    }
    const applied = settingsWithMcpServers({
      "t3-ssh": {
        enabled: true,
        transport: {
          type: "http",
          url: SSH_TARGET_URL,
          headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
        },
      },
    });
    expect(sshMcpProvisionApplied(applied, plan)).toBe(true);
    expect(sshMcpProvisionApplied(settingsWithMcpServers({}), plan)).toBe(false);
  });
});

describe("SshMcpSyncState", () => {
  afterEach(() => {
    __resetSshMcpSyncBookmarkMemoryForTests();
  });

  it("keeps secret fields out of the settings summary even when the broker is unavailable", () => {
    const base = {
      mode: "builtin",
      serverName: "t3-ssh",
      autoProvisionMcp: true,
      mcpEndpoint: SSH_TARGET_URL,
      mcpToken: SSH_TOKEN,
    } as const;
    expect(
      sshMcpSummary({ ...base, available: true, tokenFingerprint: SSH_TOKEN_FINGERPRINT }),
    ).toEqual({
      available: true,
      serverName: "t3-ssh",
      mcpEndpoint: SSH_TARGET_URL,
      tokenFingerprint: SSH_TOKEN_FINGERPRINT,
    });
    expect(sshMcpSummary({ ...base, available: false, reason: "no-hosts" })).not.toHaveProperty(
      "mcpToken",
    );
  });
  it("rejects oversized Hub responses before decoding", async () => {
    vi.stubGlobal("fetch", async () => new Response(" ".repeat(4 * 1024 * 1024 + 1)));
    try {
      await expect(fetchSshMcpProvision()).rejects.toThrow("4 MiB");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("dispatches only once for repeated stale settings, but allows rotation and reconnect", () => {
    const attempts = new Map<string, string>();
    const key = "hub|endpoint|fingerprint";
    expect(claimSshMcpAttempt(attempts, "machine", key)).toBe(true);
    for (let tick = 0; tick < 100; tick++) {
      expect(claimSshMcpAttempt(attempts, "machine", key)).toBe(false);
    }
    expect(claimSshMcpAttempt(attempts, "other", key)).toBe(true);
    expect(claimSshMcpAttempt(attempts, "machine", "rotated")).toBe(true);
    attempts.delete("machine");
    expect(claimSshMcpAttempt(attempts, "machine", "rotated")).toBe(true);
  });
  it("does not publish a second bookmark write for an unchanged token and endpoint", () => {
    const storage = new MemoryStorage();
    const write = vi.spyOn(storage, "setItem");
    const bookmark = { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT };
    writeSshMcpSyncBookmark("machine", bookmark, storage);
    writeSshMcpSyncBookmark("machine", { ...bookmark }, storage);
    expect(write).toHaveBeenCalledTimes(1);
    writeSshMcpSyncBookmark("machine", { ...bookmark, tokenFingerprint: "rotated" }, storage);
    expect(write).toHaveBeenCalledTimes(2);
  });
  it("keeps a bookmark visible for this page when the browser rejects the write", () => {
    const storage = new MemoryStorage();
    storage.failWrites = true;
    const bookmark = { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT };
    __resetSshMcpSyncBookmarkMemoryForTests();
    try {
      writeSshMcpSyncBookmark("machine", bookmark, storage);
      expect(readSshMcpSyncState(storage)).toEqual({ machine: bookmark });
      expect(readSshMcpBookmarkSnapshot(storage)).toBe(JSON.stringify({ machine: bookmark }));
    } finally {
      __resetSshMcpSyncBookmarkMemoryForTests();
    }
  });
  it("writes the in-memory fallback back once storage recovers", () => {
    const storage = new MemoryStorage();
    const first = { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT };
    const second = { url: "https://other.example.com/mcp", tokenFingerprint: "rotated" };
    storage.failWrites = true;
    writeSshMcpSyncBookmark("first", first, storage);
    storage.failWrites = false;
    writeSshMcpSyncBookmark("second", second, storage);
    expect(readSshMcpSyncState(storage)).toEqual({ first, second });
    expect(JSON.parse(storage.getItem(HUB_SSH_MCP_SYNC_STORAGE_KEY) ?? "")).toEqual({
      first,
      second,
    });
  });
  it("retries the same failed bookmark once storage accepts writes", () => {
    const storage = new MemoryStorage();
    const bookmark = { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT };
    storage.failWrites = true;
    writeSshMcpSyncBookmark("machine", bookmark, storage);
    storage.failWrites = false;
    writeSshMcpSyncBookmark("machine", bookmark, storage);
    expect(readSshMcpSyncState(storage)).toEqual({ machine: bookmark });
    expect(readSshMcpBookmarkSnapshot(storage)).toBe(JSON.stringify({ machine: bookmark }));
  });
  it("lets a newer value persisted by another tab win over a failed write", () => {
    const storage = new MemoryStorage();
    const failed = { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT };
    const fromAnotherTab = { url: SSH_TARGET_URL, tokenFingerprint: "other-tab" };
    storage.failWrites = true;
    writeSshMcpSyncBookmark("machine", failed, storage);
    storage.failWrites = false;
    storage.setItem(HUB_SSH_MCP_SYNC_STORAGE_KEY, JSON.stringify({ machine: fromAnotherTab }));
    expect(readSshMcpSyncState(storage)).toEqual({ machine: fromAnotherTab });
  });
  it("persists a URL and fingerprints per machine, never the token", () => {
    const storage = new MemoryStorage();
    expect(readSshMcpSyncState(storage)).toEqual({});
    writeSshMcpSyncBookmark(
      "pve",
      { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT },
      storage,
    );
    writeSshMcpSyncBookmark(
      "wsl",
      { url: "https://other.example.com/mcp", tokenFingerprint: "000000000000" },
      storage,
    );
    expect(readSshMcpSyncState(storage)).toEqual({
      pve: { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT },
      wsl: { url: "https://other.example.com/mcp", tokenFingerprint: "000000000000" },
    });
    const raw = storage.getItem(HUB_SSH_MCP_SYNC_STORAGE_KEY) ?? "";
    expect(raw).not.toContain(SSH_TOKEN);
    expect(Object.keys(JSON.parse(raw)["pve"]).sort()).toEqual(["tokenFingerprint", "url"]);
  });

  it("drops bookmarks that are not a URL and fingerprint pair", () => {
    const storage = new MemoryStorage();
    storage.setItem(
      HUB_SSH_MCP_SYNC_STORAGE_KEY,
      JSON.stringify({ pve: "nope", wsl: { url: 2 }, mac: { url: "u", tokenFingerprint: "f" } }),
    );
    expect(readSshMcpSyncState(storage)).toEqual({ mac: { url: "u", tokenFingerprint: "f" } });
  });

  it("answers nothing without storage", () => {
    expect(readSshMcpSyncState(null)).toEqual({});
  });
});

describe("inspectEnvironmentSshMcpStatus", () => {
  const connectedWith = (mcpServers: Record<string, unknown>) => ({
    connected: true,
    targetSettings: settingsWithMcpServers(mcpServers),
    serverName: HUB_SSH_MCP_SERVER_NAME,
    targetUrl: SSH_TARGET_URL,
    tokenFingerprint: SSH_TOKEN_FINGERPRINT,
    lastSynced: { url: SSH_TARGET_URL, tokenFingerprint: SSH_TOKEN_FINGERPRINT },
  });
  const syncedServer = {
    enabled: true,
    transport: {
      type: "http",
      url: SSH_TARGET_URL,
      headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    },
  };

  it("counts only machines that can actually receive a patch as pending", () => {
    const machine = (environmentId: string, servers: Record<string, unknown> = {}) => ({
      environmentId,
      connection: { phase: "connected" },
      serverConfig: { settings: settingsWithMcpServers(servers) },
    });
    const input = {
      machines: [
        machine("hub", { "t3-ssh": syncedServer }),
        machine("pending"),
        { ...machine("offline"), connection: { phase: "reconnecting" } },
        { ...machine("loading"), serverConfig: null },
        machine("read-only"),
        machine("conflict", { "t3-ssh": { transport: { type: "stdio" } } }),
      ],
      primaryId: "hub",
      writable: new Set(["hub", "pending", "offline", "loading", "conflict"]),
      serverName: HUB_SSH_MCP_SERVER_NAME,
      targetUrl: SSH_TARGET_URL,
      tokenFingerprint: SSH_TOKEN_FINGERPRINT,
      bookmarks: { hub: connectedWith({}).lastSynced },
    };
    expect(summarizeSshMcpSync(input)).toEqual({ synced: 1, pending: 1, skipped: 4 });
    expect(summarizeSshMcpSync({ ...input, targetUrl: "http://localhost:3790/mcp" })).toEqual({
      synced: 0,
      pending: 1,
      skipped: 5,
    });
  });

  it("reports a disconnected machine first", () => {
    expect(inspectEnvironmentSshMcpStatus({ ...connectedWith({}), connected: false })).toBe(
      "disconnected",
    );
    expect(
      inspectEnvironmentSshMcpStatus({
        ...connectedWith({}),
        targetSettings: null,
      }),
    ).toBe("needs-sync");
  });

  it("reports a machine with no server as needing a sync", () => {
    expect(inspectEnvironmentSshMcpStatus(connectedWith({}))).toBe("needs-sync");
  });

  it("reports a same-name stdio server as a conflict", () => {
    expect(
      inspectEnvironmentSshMcpStatus(
        connectedWith({
          "t3-ssh": { enabled: true, transport: { type: "stdio", command: "ssh", args: [] } },
        }),
      ),
    ).toBe("conflict");
  });

  it("reports synced, and a machine the user switched off apart", () => {
    expect(inspectEnvironmentSshMcpStatus(connectedWith({ "t3-ssh": syncedServer }))).toBe(
      "synced",
    );
    expect(
      inspectEnvironmentSshMcpStatus(
        connectedWith({ "t3-ssh": { ...syncedServer, enabled: false } }),
      ),
    ).toBe("disabled-on-host");
  });

  it("reports a machine whose token or URL is stale as needing a sync", () => {
    expect(
      inspectEnvironmentSshMcpStatus({
        ...connectedWith({ "t3-ssh": syncedServer }),
        tokenFingerprint: "ffffffffffff",
      }),
    ).toBe("needs-sync");
    expect(
      inspectEnvironmentSshMcpStatus({
        ...connectedWith({
          "t3-ssh": {
            ...syncedServer,
            transport: { ...syncedServer.transport, url: "https://old/mcp" },
          },
        }),
      }),
    ).toBe("needs-sync");
    expect(
      inspectEnvironmentSshMcpStatus({
        ...connectedWith({ "t3-ssh": syncedServer }),
        tokenFingerprint: null,
      }),
    ).toBe("needs-sync");
  });
});

describe("resolveEffectiveSshMcpEndpoint", () => {
  it("keeps a saved endpoint and falls back to the Hub proxy path", () => {
    expect(resolveEffectiveSshMcpEndpoint("  https://saved.example.com/mcp  ")).toBe(
      "https://saved.example.com/mcp",
    );
    expect(resolveEffectiveSshMcpEndpoint("", "https://hub.example.com")).toBe(
      "https://hub.example.com/proxy/hub/ssh/mcp",
    );
    expect(resolveEffectiveSshMcpEndpoint("   ", "https://hub.example.com")).toBe(
      "https://hub.example.com/proxy/hub/ssh/mcp",
    );
  });
});

describe("isLoopbackUrl", () => {
  it("recognises the loopback forms, with or without a scheme", () => {
    for (const url of [
      "http://localhost:3773/proxy/hub/ssh/mcp",
      "http://127.0.0.1:3790/mcp",
      "http://[::1]:3790/mcp",
      "127.0.0.1:3790/mcp",
      "localhost:3790",
    ]) {
      expect([url, isLoopbackUrl(url)]).toEqual([url, true]);
    }
  });

  it("keeps a remote, a LAN or an empty address out", () => {
    for (const url of [
      "https://hub.example.com/proxy/hub/ssh/mcp",
      "http://192.168.1.10:3790/mcp",
      "http://10.0.0.5:3790/mcp",
      "",
    ]) {
      expect([url, isLoopbackUrl(url)]).toEqual([url, false]);
    }
  });
});

describe("shared server settings coverage", () => {
  it("covers every key of ServerSettings between the two lists", () => {
    const union = [...HUB_SHARED_SERVER_SETTING_KEYS, ...HUB_LOCAL_ONLY_SERVER_SETTING_KEYS].sort();
    expect(union).toEqual(Object.keys(ServerSettings.fields).sort());
  });

  it("keeps a key out of both lists and duplicates out of each", () => {
    const shared: ReadonlySet<string> = new Set(HUB_SHARED_SERVER_SETTING_KEYS);
    expect(shared.size).toBe(HUB_SHARED_SERVER_SETTING_KEYS.length);
    expect(new Set(HUB_LOCAL_ONLY_SERVER_SETTING_KEYS).size).toBe(
      HUB_LOCAL_ONLY_SERVER_SETTING_KEYS.length,
    );
    expect(HUB_LOCAL_ONLY_SERVER_SETTING_KEYS.filter((key) => shared.has(key))).toEqual([]);
  });

  it("keeps speech hardware and host security policy on this machine", () => {
    const localOnly: ReadonlySet<string> = new Set(HUB_LOCAL_ONLY_SERVER_SETTING_KEYS);
    const shared: ReadonlySet<string> = new Set(HUB_SHARED_SERVER_SETTING_KEYS);
    for (const key of [
      "speechModelId",
      "speechAcceleration",
      "requireConnectDeviceApproval",
      "enablePreviewTunnel",
      "guestSharingEnabled",
      "workflowsEnabled",
      "defaultProjectScripts",
      "enableDeviceSupport",
      "enableAgentDeviceAccess",
      "deleteOldToolCalls",
      "eagerMcpServers",
      "telemetryTier",
      "telemetryTierUpdatedAt",
    ]) {
      expect([key, localOnly.has(key), shared.has(key)]).toEqual([key, true, false]);
    }
  });
});

describe("profile sync round trip", () => {
  const decodePatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);

  it("encodes to JSON the patch schema accepts, Durations included", () => {
    const shared = extractSharedServerSettings(sharedEverything());
    const stored = JSON.parse(JSON.stringify(shared)) as Record<string, unknown>;

    // A Duration that stringified as-is would reach the Hub as an empty object.
    expect(stored["backgroundActivity"]).toEqual({
      ...(stored["backgroundActivity"] as Record<string, unknown>),
      overrides: { automaticGitFetchInterval: 300_000, providerHealthRefreshInterval: 30_000 },
    });
    expect(stored["favorites"]).toEqual([{ provider: "codex", model: "gpt-5" }]);
    expect(Object.keys(stored["mcpServers"] as Record<string, unknown>)).toEqual(["docs"]);

    const decoded = decodePatch(stored);
    expect(Object.keys(decoded).sort()).toEqual(Object.keys(stored).sort());
    expect(decoded["backgroundActivity"]?.overrides?.automaticGitFetchInterval).toEqual(
      Duration.minutes(5),
    );

    const patch = filterHubServerPatchForEnvironment(stored, {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {},
    });
    expect(Object.keys(patch).sort()).toEqual(Object.keys(stored).sort());
    expect(patch["backgroundActivity"]).toEqual(decoded["backgroundActivity"]);
  });

  it("does not read a Duration as a change against the milliseconds the Hub stores", () => {
    const local = extractSharedServerSettings(sharedEverything());
    expect(sharedSettingsMatch(local, JSON.parse(JSON.stringify(local)))).toBe(true);
  });

  it("drops a null favorites map instead of sending one the patch rejects", () => {
    expect(
      extractSharedServerSettings({ favorites: null, providerModelPreferences: null }),
    ).toEqual({});
    expect(
      filterHubServerPatchForEnvironment({
        favorites: null,
        providerModelPreferences: null,
        defaultAutoPull: true,
      }),
    ).toEqual({ defaultAutoPull: true });
  });

  it("drops only the field this machine cannot read", () => {
    expect(
      filterHubServerPatchForEnvironment({ responseStreamingMode: "bogus", defaultAutoPull: true }),
    ).toEqual({ defaultAutoPull: true });
  });

  it("filters all six model selections", () => {
    const unknownProvider = { instanceId: "missing", model: "gpt-5" };
    expect(
      filterHubServerPatchForEnvironment(
        {
          textGenerationModelSelection: unknownProvider,
          defaultModelSelection: unknownProvider,
          fallbackModelSelection: unknownProvider,
          speechPostProcessingModelSelection: unknownProvider,
          sourceControlWriterModelSelection: unknownProvider,
          reviewGuideModelSelection: unknownProvider,
          defaultAutoPull: true,
        },
        { ...DEFAULT_SERVER_SETTINGS, providerInstances: {} },
      ),
    ).toEqual({ defaultAutoPull: true });
  });
});

describe("onlyChangedSharedSettings", () => {
  const target = {
    ...DEFAULT_SERVER_SETTINGS,
    responseStreamingMode: "turn" as const,
    defaultAutoPull: false,
  };

  it("drops a key the machine already holds, so only a real change asks for its scopes", () => {
    expect(
      onlyChangedSharedSettings(
        {
          responseStreamingMode: "turn",
          defaultAutoPull: true,
        },
        target,
      ),
    ).toEqual({ defaultAutoPull: true });
  });

  it("keeps every key when the target settings are unknown", () => {
    const patch = { defaultAutoPull: true };
    expect(onlyChangedSharedSettings(patch, null)).toEqual(patch);
  });

  it("compares a Duration against the milliseconds the Hub stored for it", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivity: {
        ...DEFAULT_SERVER_SETTINGS.backgroundActivity,
        overrides: {
          ...DEFAULT_SERVER_SETTINGS.backgroundActivity.overrides,
          automaticGitFetchInterval: Duration.minutes(5),
        },
      },
    };
    const encoded = extractSharedServerSettings(settings);
    expect(onlyChangedSharedSettings(encoded, settings)).toEqual({});
  });

  it("keeps a newly added MCP server", () => {
    const patch = {
      mcpServers: {
        docs: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.example.com/mcp", headers: [] },
        },
      },
    };
    expect(onlyChangedSharedSettings(patch, target)).toEqual(patch);
  });
});

describe("applyLocalThemeState storage failures", () => {
  class RefusingStorage extends MemoryStorage {
    override setItem(key: string, value: string): void {
      if (key === "t3code:theme") throw new Error("QuotaExceededError");
      super.setItem(key, value);
    }

    override getItem(key: string): string | null {
      if (key === "t3code:themes:v1") throw new Error("SecurityError");
      return super.getItem(key);
    }
  }

  it("writes the remaining keys when one read or write is refused", () => {
    const storage = new RefusingStorage();
    const changed = applyLocalThemeState(
      {
        "t3code:theme": "dark",
        "t3code:themes:v1": "{}",
        "t3code:theme-follow-system": "false",
      },
      storage,
    );
    expect(changed).toEqual(["t3code:theme-follow-system"]);
    expect(storage.getItem("t3code:theme")).toBeNull();
  });
});

describe("probeHubProxyEnabledWithRetry", () => {
  afterEach(() => {
    __resetHubProxyProbeForTests();
    vi.unstubAllGlobals();
  });

  it("retries a Hub that answers 503 while it starts", async () => {
    const responses = [
      new Response(null, { status: 503 }),
      new Response(null, { status: 503 }),
      Response.json({ enabled: true }),
    ];
    const fetchMock = vi.fn(async () => responses.shift() ?? new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:3773" } });
    const sleeps: Array<number> = [];

    await expect(
      probeHubProxyEnabledWithRetry({
        delaysMs: [1, 2, 3],
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([1, 2]);
  });

  it("stops after the bounded attempts", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:3773" } });

    await expect(
      probeHubProxyEnabledWithRetry({ delaysMs: [1, 2], sleep: async () => undefined }),
    ).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
