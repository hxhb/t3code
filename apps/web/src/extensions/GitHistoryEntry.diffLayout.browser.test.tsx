import type { ReviewDiffFileStat } from "@t3tools/contracts/review";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { getRenderablePatch } from "~/lib/diffRendering";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { GitHistoryDiffContent, GitHistoryFilePreviewView } from "./GitHistoryEntry";
import type { GitHistoryCommit } from "./gitHistory";

const commit: GitHistoryCommit = {
  sha: "0123456789abcdef0123456789abcdef01234567",
  subject: "Tune the history preview",
  author: "Ada",
  authoredAt: "2026-01-02T03:04:05.000Z",
};

const file: ReviewDiffFileStat = {
  path: "src/file.ts",
  previousPath: null,
  changeType: "change",
  additions: 1,
  deletions: 1,
};

const parsed = getRenderablePatch(
  [
    "diff --git a/src/file.ts b/src/file.ts",
    "--- a/src/file.ts",
    "+++ b/src/file.ts",
    "@@ -1 +1 @@",
    "-before",
    "+after",
  ].join("\n"),
  "git-history-diff-layout-test",
);
if (parsed?.kind !== "files") throw new Error("Expected a file diff");

function renderPreview() {
  return render(
    <div style={{ position: "relative", height: 480, width: 760 }}>
      <GitHistoryFilePreviewView
        commit={commit}
        file={file}
        renderable={parsed}
        error={null}
        loading={false}
        onBack={() => {}}
      />
    </div>,
  );
}

function renderedDiff(container: HTMLElement): HTMLElement | null {
  return (
    container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLElement>("[data-diff]") ?? null
  );
}

async function waitForRenderedDiff(screen: Awaited<ReturnType<typeof renderPreview>>) {
  await expect.element(screen.getByText("Loading code...")).not.toBeInTheDocument();
  await expect.element(screen.getByText("after")).toBeVisible();
  return renderedDiff(screen.container)!;
}

it("follows the shared stacked layout and wrapping setting", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffLayout: "stacked",
    wordWrap: true,
  });
  await using screen = await renderPreview();

  const diff = await waitForRenderedDiff(screen);
  await expect.element(diff).toHaveAttribute("data-diff-type", "single");
  await expect.element(diff).toHaveAttribute("data-overflow", "wrap");
});

it("follows the shared split layout and scroll setting", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffLayout: "split",
    wordWrap: false,
  });
  await using screen = await renderPreview();

  const diff = await waitForRenderedDiff(screen);
  await expect.element(diff).toHaveAttribute("data-diff-type", "split");
  await expect.element(diff).toHaveAttribute("data-overflow", "scroll");
  expect(
    screen.getByRole("button", { name: "Split diff view" }).element().getAttribute("aria-pressed"),
  ).toBe("true");
});

it("reflects the shared layout control and toggles wrapping locally", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffLayout: "stacked",
    wordWrap: true,
  });
  await using screen = await renderPreview();

  expect(
    screen
      .getByRole("button", { name: "Stacked diff view" })
      .element()
      .getAttribute("aria-pressed"),
  ).toBe("true");
  await waitForRenderedDiff(screen);

  await userEvent.click(screen.getByRole("button", { name: "Disable diff line wrapping" }));
  await expect
    .poll(() => renderedDiff(screen.container)?.getAttribute("data-overflow"))
    .toBe("scroll");
});

it("uses the global code font size for raw patch previews and inline diffs", async () => {
  const rawPatch = {
    kind: "raw" as const,
    reason: "Raw fallback",
    text: "const value = 42;",
  };
  const root = document.documentElement;
  const previousCodeSize = root.style.getPropertyValue("--font-size-code");
  root.style.setProperty("--font-size-code", "17px");
  try {
    await using previewScreen = await render(
      <div style={{ position: "relative", height: 320, width: 640 }}>
        <GitHistoryFilePreviewView
          commit={commit}
          file={file}
          renderable={rawPatch}
          error={null}
          loading={false}
          onBack={() => {}}
        />
      </div>,
    );
    const previewPre = previewScreen.container.querySelector("pre");
    expect(previewPre).not.toBeNull();
    expect(getComputedStyle(previewPre!).fontSize).toBe("17px");

    await using inlineScreen = await render(
      <div style={{ width: 640 }}>
        <GitHistoryDiffContent
          mode="inline"
          commitSha={commit.sha}
          renderable={rawPatch}
          error={null}
          loading={false}
          diffLayout="stacked"
          wordWrap={true}
        />
      </div>,
    );
    const inlinePre = inlineScreen.container.querySelector("pre");
    expect(inlinePre).not.toBeNull();
    expect(getComputedStyle(inlinePre!).fontSize).toBe("17px");
  } finally {
    if (previousCodeSize) root.style.setProperty("--font-size-code", previousCodeSize);
    else root.style.removeProperty("--font-size-code");
  }
});

it("renders inline native diffs with the shared layout and wrapping settings", async () => {
  await using screen = await render(
    <div style={{ width: 640 }}>
      <GitHistoryDiffContent
        mode="inline"
        commitSha={commit.sha}
        diffKey="inline-layout"
        renderable={parsed}
        error={null}
        loading={false}
        diffLayout="split"
        wordWrap={true}
      />
    </div>,
  );

  const diff = await waitForRenderedDiff(screen);
  await expect.element(diff).toHaveAttribute("data-diff-type", "split");
  await expect.element(diff).toHaveAttribute("data-overflow", "wrap");
});
