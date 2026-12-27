import "~/index.css";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../test/render";
import { LocalServicePreviewSettings, MachineSyncRow } from "./HubExtensionsSettingsSection";
import { localPreviewTarget } from "./localServicePreview";
import {
  HUB_SSH_MCP_SYNC_STORAGE_KEY,
  SSH_MCP_SYNC_UPDATED_EVENT,
  __resetSshMcpSyncBookmarkMemoryForTests,
  writeSshMcpSyncBookmark,
} from "./hubProfileSync";

it("routes only plain local service clicks and respects the device switch immediately", async () => {
  const key = "t3code:local-service-preview:v1";
  const prior = localStorage.getItem(key);
  const url = "http://0.0.0.0:5173/report?x=1#top";
  const click = { ctrlKey: false, metaKey: false };
  try {
    localStorage.removeItem(key);
    await using screen = await render(<LocalServicePreviewSettings />, { locale: "zh" });
    const toggle = screen.getByRole("switch", { name: "本地服务链接自动预览" });
    await expect.element(toggle).toBeChecked();
    expect(localPreviewTarget(url, click)).toBe("http://127.0.0.1:5173/report?x=1#top");
    for (const modifier of [
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
    ]) {
      expect(localPreviewTarget(url, { ...click, ...modifier })).toBeNull();
    }
    await toggle.click();
    expect(localPreviewTarget(url, click)).toBeNull();
    await toggle.click();
    expect(localPreviewTarget(url, click)).not.toBeNull();
  } finally {
    if (prior === null) localStorage.removeItem(key);
    else localStorage.setItem(key, prior);
  }
});

it("keeps the machine count and button stable across repeated bookmarks and loading snapshots", async () => {
  const url = "https://hub.example.com/mcp";
  const bookmark = { url, tokenFingerprint: "test-fingerprint" };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: {
      "t3-ssh": {
        enabled: true,
        transport: {
          type: "http",
          url,
          headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
        },
      },
    },
  } as ServerSettings;
  const machines = ["hub", "peer", "third"].map((environmentId) => ({
    environmentId,
    connection: { phase: "connected" },
    serverConfig: { settings },
  }));
  const onSync = vi.fn();
  const notifications = vi.fn();
  const previous = localStorage.getItem(HUB_SSH_MCP_SYNC_STORAGE_KEY);
  const row = (loading: boolean) => (
    <MachineSyncRow
      machines={machines.map((machine) =>
        loading && machine.environmentId === "third" ? { ...machine, serverConfig: null } : machine,
      )}
      primaryId="hub"
      writable={new Set(["hub", "peer", "third"])}
      provision={{
        available: true,
        serverName: "t3-ssh",
        mcpEndpoint: url,
        tokenFingerprint: bookmark.tokenFingerprint,
      }}
      enabled
      busy={null}
      onSync={onSync}
    />
  );
  try {
    localStorage.removeItem(HUB_SSH_MCP_SYNC_STORAGE_KEY);
    writeSshMcpSyncBookmark("hub", bookmark);
    writeSshMcpSyncBookmark("peer", bookmark);
    window.addEventListener(SSH_MCP_SYNC_UPDATED_EVENT, notifications);
    await using screen = await render(row(false), { locale: "zh" });
    const button = screen.getByRole("button");
    const top = button.element().getBoundingClientRect().top;
    expect(screen.container.textContent).toContain("2 / 3");
    expect(screen.container.textContent).toContain("1 台机器需要同步");
    await act(() => {
      for (let index = 0; index < 100; index++) writeSshMcpSyncBookmark("peer", bookmark);
    });
    expect(notifications).not.toHaveBeenCalled();
    await screen.rerender(row(true));
    expect(screen.container.textContent).toContain("1 台机器暂不参与同步");
    await screen.rerender(row(false));
    await act(() => writeSshMcpSyncBookmark("third", bookmark));
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(screen.container.textContent).toContain("3 / 3");
    expect(button.element().getBoundingClientRect().top).toBe(top);
    await button.click();
    expect(onSync).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener(SSH_MCP_SYNC_UPDATED_EVENT, notifications);
    if (previous === null) localStorage.removeItem(HUB_SSH_MCP_SYNC_STORAGE_KEY);
    else localStorage.setItem(HUB_SSH_MCP_SYNC_STORAGE_KEY, previous);
  }
});

it("counts this page's writes when localStorage rejects the bookmark", async () => {
  const url = "https://hub.example.com/mcp";
  const bookmark = { url, tokenFingerprint: "test-fingerprint" };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: {
      "t3-ssh": {
        enabled: true,
        transport: {
          type: "http",
          url,
          headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
        },
      },
    },
  } as ServerSettings;
  const machines = ["hub", "peer", "third"].map((environmentId) => ({
    environmentId,
    connection: { phase: "connected" },
    serverConfig: { settings },
  }));
  const previous = localStorage.getItem(HUB_SSH_MCP_SYNC_STORAGE_KEY);
  const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  });
  __resetSshMcpSyncBookmarkMemoryForTests();
  try {
    localStorage.removeItem(HUB_SSH_MCP_SYNC_STORAGE_KEY);
    await using screen = await render(
      <MachineSyncRow
        machines={machines}
        primaryId="hub"
        writable={new Set(["hub", "peer", "third"])}
        provision={{
          available: true,
          serverName: "t3-ssh",
          mcpEndpoint: url,
          tokenFingerprint: bookmark.tokenFingerprint,
        }}
        enabled
        busy={null}
        onSync={() => undefined}
      />,
      { locale: "zh" },
    );
    expect(screen.container.textContent).toContain("0 / 3");
    await act(() => {
      for (const environmentId of ["hub", "peer", "third"]) {
        writeSshMcpSyncBookmark(environmentId, bookmark);
      }
    });
    expect(screen.container.textContent).toContain("3 / 3");
    expect(screen.container.textContent).toContain("仅本页有效");
  } finally {
    setItem.mockRestore();
    __resetSshMcpSyncBookmarkMemoryForTests();
    if (previous === null) localStorage.removeItem(HUB_SSH_MCP_SYNC_STORAGE_KEY);
    else localStorage.setItem(HUB_SSH_MCP_SYNC_STORAGE_KEY, previous);
  }
});
