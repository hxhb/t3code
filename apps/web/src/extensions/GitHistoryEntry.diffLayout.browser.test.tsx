import type { ReviewDiffFileStat } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { getRenderablePatch } from "~/lib/diffRendering";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { GitHistoryFilePreviewView } from "./GitHistoryEntry";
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

function renderedDiff(container: HTMLElement): Element | null {
  return (
    container.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-diff]") ?? null
  );
}

it("follows the shared stacked layout and wrapping setting", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffLayout: "stacked",
    wordWrap: true,
  });
  await using screen = await renderPreview();

  await vi.waitFor(() => {
    const diff = renderedDiff(screen.container);
    expect(diff?.getAttribute("data-diff-type")).toBe("single");
    expect(diff?.getAttribute("data-overflow")).toBe("wrap");
  });
});

it("follows the shared split layout and scroll setting", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffLayout: "split",
    wordWrap: false,
  });
  await using screen = await renderPreview();

  await vi.waitFor(() => {
    const diff = renderedDiff(screen.container);
    expect(diff?.getAttribute("data-diff-type")).toBe("split");
    expect(diff?.getAttribute("data-overflow")).toBe("scroll");
  });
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

  await userEvent.click(screen.getByRole("button", { name: "Disable diff line wrapping" }));
  await vi.waitFor(() =>
    expect(renderedDiff(screen.container)?.getAttribute("data-overflow")).toBe("scroll"),
  );
});
