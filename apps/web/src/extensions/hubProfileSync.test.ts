import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetHubProxyProbeForTests,
  applyLocalThemeState,
  changedClientSettingsPatch,
  extractSharedServerSettings,
  filterHubServerPatchForEnvironment,
  HUB_SHARED_SERVER_SETTING_KEYS,
  probeHubProxyEnabled,
  readLocalThemeState,
  readHubProfileSyncState,
  sanitizeMcpServersForSync,
  sharedSettingsMatch,
  THEME_STORAGE_KEYS,
  writeHubProfileSyncState,
  type KeyValueStorage,
} from "./hubProfileSync";

class MemoryStorage implements KeyValueStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const settingsWithLocalOnlyState = {
  responseStreamingMode: "paragraph",
  defaultAutoPull: true,
  favorites: ["codex:gpt-5"],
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
      favorites: ["codex:gpt-5"],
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

  it("never emits a key outside its whitelist", () => {
    const settings = {
      ...Object.fromEntries(HUB_SHARED_SERVER_SETTING_KEYS.map((key) => [key, 1])),
      mcpServers: { files: { enabled: true, transport: { type: "stdio", command: "npx" } } },
    };
    const shared = extractSharedServerSettings(settings);
    expect(Object.keys(shared).sort()).toEqual([...HUB_SHARED_SERVER_SETTING_KEYS].sort());
  });

  it("syncs the sanitized mcp servers only", () => {
    const shared = extractSharedServerSettings({
      mcpServers: {
        files: {
          enabled: true,
          transport: { type: "stdio", command: "npx", args: ["-y", "server"], env: [] },
        },
      },
    });
    expect(shared).toEqual({
      mcpServers: {
        files: {
          enabled: true,
          transport: { type: "stdio", command: "npx", args: ["-y", "server"], env: [] },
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
      tools: {
        enabled: false,
        transport: { type: "stdio", command: "t3-mcp", args: [], env: [] },
      },
    });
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

  it("drops a model selection whose provider the target machine does not have", () => {
    const patch = {
      responseStreamingMode: "full",
      textGenerationModelSelection: { instanceId: "wsl-openai", model: "gpt-5" },
      defaultModelSelection: { instanceId: "wsl-openai", model: "gpt-5" },
    };
    expect(filterHubServerPatchForEnvironment(patch, targetSettings)).toEqual({
      responseStreamingMode: "full",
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
        newTools: { enabled: true, transport: { type: "stdio", command: "npx", args: [] } },
      },
    };
    expect(filterHubServerPatchForEnvironment(patch, target)).toEqual({
      mcpServers: {
        newTools: { enabled: true, transport: { type: "stdio", command: "npx", args: [] } },
      },
    });
  });

  it("keeps the patch whole when the target settings are unknown", () => {
    const patch = { textGenerationModelSelection: { instanceId: "wsl-openai", model: "gpt-5" } };
    expect(filterHubServerPatchForEnvironment(patch, null)).toEqual(patch);
  });
});

describe("theme storage", () => {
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
});
