import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { RightPanelTabs, type RightPanelTabsProps } from "../components/RightPanelTabs";

const noop = () => {};

const props: RightPanelTabsProps = {
  mode: "inline",
  open: true,
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  getShortcutContext: () => ({
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    isWeb: true,
    isDesktop: false,
  }),
  surfaces: [{ id: "diff", kind: "diff" }],
  environmentId: EnvironmentId.make("environment-git-history"),
  activeSurfaceId: "diff",
  pendingSurfaceIds: new Set(),
  previewSessions: {},
  desktopByTabId: {},
  terminalLabelsById: new Map(),
  onActivate: noop,
  onCloseSurface: noop,
  onCloseSelectedSurfaces: noop,
  onCloseOtherSurfaces: noop,
  onCloseSurfacesToRight: noop,
  onCloseAllSurfaces: noop,
  onCopyFilePath: noop,
  onAddBrowser: noop,
  onAddBrowserInProfile: noop,
  onAddTerminal: noop,
  onAddDiff: noop,
  onAddFiles: noop,
  onAddPullRequest: noop,
  onAddPullRequests: noop,
  onAddDevice: noop,
  browserAvailable: true,
  terminalAvailable: true,
  diffAvailable: true,
  filesAvailable: true,
  pullRequestAvailable: true,
  pullRequestsAvailable: true,
  deviceAvailable: true,
  children: null,
};

it("opens History directly from the expanded panel or from the add surface menu after Diff", async () => {
  const onGitHistory = vi.fn();
  await using screen = await render(
    <RightPanelTabs
      {...props}
      surfaces={[{ id: "files", kind: "files" }]}
      activeSurfaceId="files"
      gitHistoryAction={{ label: "History", available: true, onClick: onGitHistory }}
    />,
  );

  const directHistory = screen.getByRole("button", { name: "Open repository history" });
  await expect.element(directHistory).toBeVisible();
  await userEvent.click(directHistory);
  expect(onGitHistory).toHaveBeenCalledTimes(1);

  await userEvent.click(screen.getByRole("button", { name: /Add panel surface/ }));
  const diff = page.getByRole("menuitem", { name: /^Diff\b/ });
  const history = page.getByRole("menuitem", { name: "History" });
  await expect.element(history).toBeVisible();
  expect(diff.element().compareDocumentPosition(history.element())).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  await userEvent.click(history);
  expect(onGitHistory).toHaveBeenCalledTimes(2);

  await userEvent.click(screen.getByRole("button", { name: /Add panel surface/ }));
  const byKeyboard = page.getByRole("menuitem", { name: "History" });
  byKeyboard.element().focus();
  await userEvent.keyboard("{Enter}");
  expect(onGitHistory).toHaveBeenCalledTimes(3);
});

it("shows History disabled without a project and ignores mouse and keyboard", async () => {
  const onGitHistory = vi.fn();
  await using screen = await render(
    <RightPanelTabs
      {...props}
      diffAvailable={false}
      filesAvailable={false}
      gitHistoryAction={{ label: "History", available: false, onClick: onGitHistory }}
    />,
  );

  expect(screen.getByRole("button", { name: "Open repository history" }).query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Add panel surface/ }));
  const history = page.getByRole("menuitem", { name: "History" });
  await expect.element(history).toBeVisible();
  expect(history.element().getAttribute("aria-disabled")).toBe("true");

  await act(() => {
    history.element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    history.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(onGitHistory).not.toHaveBeenCalled();
});

it("shows History disabled for a scratch project even when Diff is available", async () => {
  const onGitHistory = vi.fn();
  await using screen = await render(
    <RightPanelTabs
      {...props}
      diffAvailable
      filesAvailable
      gitHistoryAction={{ label: "History", available: false, onClick: onGitHistory }}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: /Add panel surface/ }));
  const history = page.getByRole("menuitem", { name: "History" });
  await expect.element(history).toBeVisible();
  expect(history.element().getAttribute("aria-disabled")).toBe("true");
  await act(() => {
    history.element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    history.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(onGitHistory).not.toHaveBeenCalled();
});

it("hides History entirely when Labs does not provide the action", async () => {
  await using screen = await render(<RightPanelTabs {...props} />);
  expect(screen.getByRole("button", { name: "Open repository history" }).query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Add panel surface/ }));
  expect(page.getByRole("menuitem", { name: "History" }).query()).toBeNull();
});
