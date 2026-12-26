import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReviewDiffFileStat } from "@t3tools/contracts/review";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { StrictMode, useLayoutEffect, useRef, useState, type UIEvent } from "react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import "~/index.css";
import { act, render, stubGlobal } from "../../test/render";
import { getRenderablePatch } from "~/lib/diffRendering";
import {
  GitHistoryCommitRowView,
  GitHistoryDiffContent,
  GitHistoryFilePreviewView,
  GitHistoryPanel,
} from "./GitHistoryEntry";
import {
  GitHistoryRequestError,
  useGitHistoryPager,
  type GitHistoryCommit,
  type GitHistoryConnection,
  type GitHistoryResult,
} from "./gitHistory";

const commit = (index: number): GitHistoryCommit => ({
  sha: String(index).padStart(40, "0"),
  subject: `Commit ${index}`,
  author: "Ada",
  authoredAt: "2026-01-02T03:04:05.000Z",
});

const pageOf = (
  start: number,
  count: number,
  hasMore: boolean,
  headSha: string | null = null,
): GitHistoryResult => ({
  commits: Array.from({ length: count }, (_, index) => commit(start + index)),
  hasMore,
  headSha,
});

function PagerHarness(props: {
  loadPage: (input: {
    offset: number;
    headSha?: string;
    signal: AbortSignal;
  }) => Promise<GitHistoryResult>;
}) {
  const [enabled, setEnabled] = useState(false);
  const [key, setKey] = useState("head:");
  const pager = useGitHistoryPager({ key, enabled, loadPage: props.loadPage });
  return (
    <>
      <button type="button" onClick={() => setEnabled(true)}>
        Open
      </button>
      <button type="button" onClick={() => setKey("dev:")}>
        Branch
      </button>
      <button type="button" onClick={() => setKey("head:fix")}>
        Search
      </button>
      <button type="button" onClick={pager.loadMore}>
        More
      </button>
      <button type="button" onClick={pager.loadMore}>
        More again
      </button>
      <output data-testid="count">{pager.commits.length}</output>
      <output data-testid="loaded">{pager.loaded ? "yes" : "no"}</output>
      <output data-testid="status">{pager.status}</output>
      <output data-testid="error">{pager.error ?? ""}</output>
      <output data-testid="error-mode">{pager.errorMode ?? ""}</output>
      <button type="button" onClick={pager.retry}>
        Retry
      </button>
    </>
  );
}

it("loads one page at a time and resets only when the filter changes", async () => {
  const calls: Array<{
    readonly offset: number;
    readonly headSha?: string;
    readonly signal: AbortSignal;
    readonly resolve: (result: GitHistoryResult) => void;
  }> = [];
  const loadPage = vi.fn(
    (input: { offset: number; headSha?: string; signal: AbortSignal }) =>
      new Promise<GitHistoryResult>((resolve) => {
        calls.push({
          offset: input.offset,
          ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
          signal: input.signal,
          resolve,
        });
      }),
  );

  await using screen = await render(<PagerHarness loadPage={loadPage} />);

  expect(loadPage).not.toHaveBeenCalled();
  expect(screen.getByTestId("status").element().textContent).toBe("loading");

  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(1));
  expect(calls[0]?.offset).toBe(0);

  await act(async () => {
    calls[0]!.resolve(pageOf(0, 50, true, "first-tip"));
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(screen.getByTestId("count").element().textContent).toBe("50"));

  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await userEvent.click(screen.getByRole("button", { name: "More again" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(2));
  expect(calls[1]?.offset).toBe(50);
  expect(calls[1]?.headSha).toBe("first-tip");
  expect(screen.getByTestId("count").element().textContent).toBe("50");

  await act(async () => {
    calls[1]!.resolve(pageOf(50, 50, true, "first-tip"));
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(screen.getByTestId("count").element().textContent).toBe("100"));

  await userEvent.click(screen.getByRole("button", { name: "Search" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(3));
  expect(calls[2]?.offset).toBe(0);
  expect(calls[2]?.headSha).toBeUndefined();
  expect(screen.getByTestId("loaded").element().textContent).toBe("no");

  await act(async () => {
    calls[2]!.resolve(pageOf(0, 1, false));
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(screen.getByTestId("count").element().textContent).toBe("1"));
});

it("passes its abort signal and cancels the in-flight page when the filter changes", async () => {
  const calls: Array<{
    readonly offset: number;
    readonly headSha?: string;
    readonly signal: AbortSignal;
  }> = [];
  const loadPage = vi.fn(
    (input: { offset: number; headSha?: string; signal: AbortSignal }) =>
      new Promise<GitHistoryResult>(() => {
        calls.push({
          offset: input.offset,
          ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
          signal: input.signal,
        });
      }),
  );

  await using screen = await render(<PagerHarness loadPage={loadPage} />);
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(1));
  expect(calls[0]?.signal.aborted).toBe(false);

  await userEvent.click(screen.getByRole("button", { name: "Branch" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(2));
  expect(calls[0]?.signal.aborted).toBe(true);
  expect(calls[1]?.offset).toBe(0);
  expect(calls[1]?.signal.aborted).toBe(false);
});

it("advances by the raw page length and keeps the first page's tip", async () => {
  const calls: Array<{
    readonly offset: number;
    readonly headSha?: string;
    readonly resolve: (result: GitHistoryResult) => void;
  }> = [];
  const loadPage = vi.fn(
    (input: { offset: number; headSha?: string; signal: AbortSignal }) =>
      new Promise<GitHistoryResult>((resolve) => {
        calls.push({
          offset: input.offset,
          ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
          resolve,
        });
      }),
  );

  await using screen = await render(<PagerHarness loadPage={loadPage} />);
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(1));
  await act(async () => {
    calls[0]!.resolve(pageOf(0, 3, true, "tip"));
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(screen.getByTestId("count").element().textContent).toBe("3"));

  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(2));
  expect(calls[1]).toMatchObject({ offset: 3, headSha: "tip" });

  await act(async () => {
    calls[1]!.resolve(pageOf(0, 3, true, "tip"));
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(screen.getByTestId("status").element().textContent).toBe("idle"));
  expect(screen.getByTestId("count").element().textContent).toBe("3");

  await userEvent.click(screen.getByRole("button", { name: "More again" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(3));
  expect(calls[2]).toMatchObject({ offset: 6, headSha: "tip" });
});

it("clears a stale error as soon as the filter changes", async () => {
  const calls: Array<{
    readonly resolve: (result: GitHistoryResult) => void;
    readonly reject: (cause: unknown) => void;
  }> = [];
  const loadPage = vi.fn(
    (_input: { offset: number; headSha?: string; signal: AbortSignal }) =>
      new Promise<GitHistoryResult>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  );

  await using screen = await render(<PagerHarness loadPage={loadPage} />);
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(1));
  await act(async () => {
    calls[0]!.reject(new Error("offline"));
    await Promise.resolve();
  });
  await vi.waitFor(() =>
    expect(screen.getByTestId("error").element().textContent).toBe("request-failed"),
  );

  await userEvent.click(screen.getByRole("button", { name: "Branch" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(2));
  await vi.waitFor(() =>
    expect(screen.getByTestId("status").element().textContent).toBe("loading"),
  );
  expect(screen.getByTestId("error").element().textContent).toBe("");
});

it("refreshes once when a page snapshot expired", async () => {
  const calls: Array<{
    readonly offset: number;
    readonly headSha?: string;
    readonly resolve: (result: GitHistoryResult) => void;
    readonly reject: (cause: unknown) => void;
  }> = [];
  const loadPage = vi.fn(
    (input: { offset: number; headSha?: string; signal: AbortSignal }) =>
      new Promise<GitHistoryResult>((resolve, reject) => {
        calls.push({
          offset: input.offset,
          ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
          resolve,
          reject,
        });
      }),
  );

  await using screen = await render(<PagerHarness loadPage={loadPage} />);
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(1));
  await act(async () => {
    calls[0]!.resolve(pageOf(0, 3, true, "expired-tip"));
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(screen.getByTestId("count").element().textContent).toBe("3"));

  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(2));
  expect(calls[1]).toMatchObject({ offset: 3, headSha: "expired-tip" });
  await act(async () => {
    calls[1]!.reject(new GitHistoryRequestError({ code: "snapshot-not-found" }));
    await Promise.resolve();
  });

  await vi.waitFor(() => expect(loadPage).toHaveBeenCalledTimes(3));
  expect(calls[2]).toMatchObject({ offset: 0 });
  expect(calls[2]?.headSha).toBeUndefined();
  expect(screen.getByTestId("error").element().textContent).toBe("");
  await act(async () => {
    calls[2]!.resolve(pageOf(10, 2, false, "fresh-tip"));
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(screen.getByTestId("count").element().textContent).toBe("2"));
  expect(screen.getByTestId("status").element().textContent).toBe("idle");
});

it("shows a pagination failure below the commits, retries the pinned page, and names the repository", async () => {
  await page.viewport(900, 700);
  const tip = "f".repeat(40);
  const requests: Array<Record<string, unknown>> = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  using _fetch = stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (requests.length === 1) {
        return json({ commits: [commit(1), commit(2), commit(3)], hasMore: true, headSha: tip });
      }
      if (requests.length === 2) return json({ error: "rate_limited" }, 429);
      return json({ commits: [commit(4), commit(5)], hasMore: false, headSha: tip });
    }),
  );
  const connection: GitHistoryConnection = {
    httpBaseUrl: "https://hub.example/proxy/env/env-1/",
    httpAuthorization: { _tag: "Bearer", token: "test-token" },
  };
  const registry = AtomRegistry.make();
  using _registryCleanup = {
    [Symbol.dispose]: () => registry.dispose(),
  };

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <div style={{ height: 600, width: 720, display: "flex", flexDirection: "column" }}>
        <GitHistoryPanel
          environmentId={EnvironmentId.make("env-history")}
          connection={connection}
          cwd="/repo"
          repositoryName="t3code"
          currentBranch="main"
        />
      </div>
    </RegistryContext.Provider>,
  );

  await vi.waitFor(() => expect(screen.container.textContent).toContain("Commit 1"));
  expect(screen.getByText("t3code", { exact: true })).toBeTruthy();
  expect(requests[0]).toEqual({ cwd: "/repo" });

  await userEvent.click(screen.getByRole("button", { name: "Load more" }));
  await expect.element(screen.getByRole("alert")).toBeVisible();
  const alert = screen.getByRole("alert");
  expect(alert.element().textContent).toContain("rate limited");
  expect(requests[1]).toEqual({ cwd: "/repo", offset: 3, headSha: tip });

  const list = screen.container.querySelector("[data-git-history-list]");
  const lastCommit = screen.container.querySelector(
    '[data-git-history-commit="0000000000000000000000000000000000000003"]',
  );
  if (list === null || lastCommit === null) throw new Error("Expected the commit list");
  expect(list.contains(alert.element())).toBe(true);
  expect(
    lastCommit.compareDocumentPosition(alert.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);

  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Commit 4"));
  expect(requests[2]).toEqual({ cwd: "/repo", offset: 3, headSha: tip });
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});

it("refreshes the latest tip after 409 snapshot_not_found without retrying the stale page", async () => {
  const tip = "f".repeat(40);
  const requests: Array<Record<string, unknown>> = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  using _fetch = stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (requests.length === 1) {
        return json({ commits: [commit(1), commit(2)], hasMore: true, headSha: tip });
      }
      if (requests.length === 2) return json({ error: "snapshot_not_found" }, 409);
      return json({ commits: [commit(9)], hasMore: false, headSha: "e".repeat(40) });
    }),
  );
  const connection: GitHistoryConnection = {
    httpBaseUrl: "https://hub.example/proxy/env/env-1/",
    httpAuthorization: { _tag: "Bearer", token: "test-token" },
  };
  const registry = AtomRegistry.make();
  using _registryCleanup = {
    [Symbol.dispose]: () => registry.dispose(),
  };

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <div style={{ height: 600, width: 720, display: "flex", flexDirection: "column" }}>
        <GitHistoryPanel
          environmentId={EnvironmentId.make("env-history")}
          connection={connection}
          cwd="/repo"
          currentBranch="main"
        />
      </div>
    </RegistryContext.Provider>,
  );

  await vi.waitFor(() => expect(screen.container.textContent).toContain("Commit 1"));
  await userEvent.click(screen.getByRole("button", { name: "Load more" }));
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Commit 9"));

  expect(requests).toEqual([
    { cwd: "/repo" },
    { cwd: "/repo", offset: 2, headSha: tip },
    { cwd: "/repo" },
  ]);
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});

it("clears the old checkout's commits when the current branch changes", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  using _fetch = stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return requests.length === 1
        ? json({ commits: [commit(1)], hasMore: false, headSha: "main-tip" })
        : json({ commits: [commit(9)], hasMore: false, headSha: "dev-tip" });
    }),
  );
  const connection: GitHistoryConnection = {
    httpBaseUrl: "https://hub.example/proxy/env/env-1/",
    httpAuthorization: { _tag: "Bearer", token: "test-token" },
  };
  const registry = AtomRegistry.make();
  using _registryCleanup = {
    [Symbol.dispose]: () => registry.dispose(),
  };
  const panel = (currentBranch: string) => (
    <RegistryContext.Provider value={registry}>
      <div style={{ height: 600, width: 720, display: "flex", flexDirection: "column" }}>
        <GitHistoryPanel
          environmentId={EnvironmentId.make("env-history")}
          connection={connection}
          cwd="/repo"
          currentBranch={currentBranch}
        />
      </div>
    </RegistryContext.Provider>
  );

  await using screen = await render(panel("main"));
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Commit 1"));

  await screen.rerender(panel("dev"));
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Commit 9"));
  expect(screen.container.textContent).not.toContain("Commit 1");
  expect(requests).toEqual([{ cwd: "/repo" }, { cwd: "/repo" }]);
  expect(screen.getByRole("combobox", { name: "History branch: dev" })).toBeTruthy();
});

it("sends one request when StrictMode mounts the panel twice", async () => {
  const calls: Array<{ readonly signal: AbortSignal }> = [];
  const loadPage = vi.fn(
    (input: { offset: number; signal: AbortSignal }) =>
      new Promise<GitHistoryResult>(() => {
        calls.push({ signal: input.signal });
      }),
  );

  function MountedHarness() {
    useGitHistoryPager({ key: "head:", enabled: true, loadPage });
    return null;
  }

  await using screen = await render(
    <StrictMode>
      <MountedHarness />
    </StrictMode>,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.container.textContent).toBe("");
  expect(loadPage).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.signal.aborted).toBe(false);
});

function ViewHarness() {
  const [expanded, setExpanded] = useState(false);
  const [expandedFileKeys, setExpandedFileKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [requestedDiffs, setRequestedDiffs] = useState<ReadonlyArray<string>>([]);
  const [preview, setPreview] = useState<{
    readonly commit: GitHistoryCommit;
    readonly file: ReviewDiffFileStat;
  } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listScrollTopRef = useRef(0);
  useLayoutEffect(() => {
    const node = listRef.current;
    if (preview !== null || node === null) return;
    node.scrollTop = listScrollTopRef.current;
  }, [preview]);
  const files: ReadonlyArray<ReviewDiffFileStat> = [
    {
      path: "src/added.ts",
      previousPath: null,
      changeType: "new",
      additions: 66,
      deletions: 0,
    },
    {
      path: "src/file.ts",
      previousPath: null,
      changeType: "change",
      additions: 12,
      deletions: 8,
    },
    {
      path: "src/removed.ts",
      previousPath: null,
      changeType: "deleted",
      additions: 0,
      deletions: 14,
    },
    {
      path: "src/new-name.ts",
      previousPath: "src/old-name.ts",
      changeType: "rename-pure",
      additions: 0,
      deletions: 0,
    },
    {
      path: "src/moved-edited.ts",
      previousPath: "src/legacy.ts",
      changeType: "rename-changed",
      additions: 5,
      deletions: 3,
    },
  ];
  const parsed = getRenderablePatch(
    [
      "diff --git a/src/file.ts b/src/file.ts",
      "--- a/src/file.ts",
      "+++ b/src/file.ts",
      "@@ -1 +1 @@",
      "-before",
      "+after",
    ].join("\n"),
    "git-history-test",
  );
  const fileKeyOf = (item: ReviewDiffFileStat) => `${item.previousPath ?? ""}\0${item.path}`;
  const toggleFile = (item: ReviewDiffFileStat) => {
    const key = fileKeyOf(item);
    const opening = !expandedFileKeys.has(key);
    setExpandedFileKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    if (opening) {
      setRequestedDiffs((seen) => (seen.includes(item.path) ? seen : [...seen, item.path]));
    }
  };

  return (
    <div style={{ position: "relative", height: 320, width: 720 }}>
      <output data-testid="requested-diffs">{requestedDiffs.join(",")}</output>
      <div
        ref={listRef}
        onScroll={(event: UIEvent<HTMLDivElement>) => {
          listScrollTopRef.current = event.currentTarget.scrollTop;
        }}
        data-testid="history-list"
        style={{ height: "100%", overflow: "auto" }}
        inert={preview !== null}
      >
        {Array.from({ length: 12 }, (_, index) => (
          <GitHistoryCommitRowView
            key={index}
            commit={commit(index)}
            expanded={index === 0 && expanded}
            files={files}
            filesLoading={false}
            filesError={null}
            expandedFileKeys={index === 0 ? expandedFileKeys : undefined}
            onToggle={() => setExpanded((value) => !value)}
            onToggleFile={index === 0 ? toggleFile : undefined}
            onPreviewFile={(selectedCommit, selectedFile) => {
              if (listRef.current !== null) listScrollTopRef.current = listRef.current.scrollTop;
              setPreview({ commit: selectedCommit, file: selectedFile });
            }}
            renderFileDiff={(selectedFile) => (
              <GitHistoryDiffContent
                mode="inline"
                commitSha={commit(index).sha}
                diffKey={selectedFile.path}
                renderable={parsed}
                error={null}
                loading={false}
                diffLayout="stacked"
                wordWrap={false}
              />
            )}
          />
        ))}
      </div>
      {preview === null ? null : (
        <GitHistoryFilePreviewView
          commit={preview.commit}
          file={preview.file}
          renderable={parsed}
          error={null}
          loading={false}
          onBack={() => setPreview(null)}
        />
      )}
    </div>
  );
}

it("expands files, opens the native diff preview, and returns to the same scroll position", async () => {
  await page.viewport(900, 700);
  await using screen = await render(<ViewHarness />);

  await userEvent.click(screen.getByRole("button", { name: /Commit 0/ }));
  await vi.waitFor(() => expect(screen.container.textContent).toContain("src/file.ts"));
  expect(screen.getByTestId("requested-diffs").element().textContent).toBe("");

  await screen
    .getByTestId("history-list")
    .screenshot({ path: "../../../../.ai/t3-git-history-expanded.png" });

  const list = screen.getByTestId("history-list").element();
  list.scrollTop = 20;
  expect(list.scrollTop).toBeGreaterThan(0);

  await userEvent.click(screen.getByRole("button", { name: "src/file.ts", exact: true }));
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Back to history" })).toBeTruthy(),
  );
  await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Loading code..."));
  await screen
    .getByTestId("git-history-preview")
    .screenshot({ path: "../../../../.ai/t3-git-history-preview.png" });

  await userEvent.click(screen.getByRole("button", { name: "Back to history" }));
  expect(list.scrollTop).toBeGreaterThan(0);
});

it("toggles multiple inline file diffs independently and keeps them open after preview", async () => {
  await page.viewport(900, 700);
  await using screen = await render(<ViewHarness />);

  await userEvent.click(screen.getByRole("button", { name: /Commit 0/ }));
  await vi.waitFor(() => expect(screen.container.textContent).toContain("src/added.ts"));

  expect(screen.getByTestId("requested-diffs").element().textContent).toBe("");
  expect(screen.container.querySelector("[data-git-history-file-diff]")).toBeNull();

  const addedToggle = screen.getByRole("button", { name: "Expand diff for src/added.ts" });
  const fileToggle = screen.getByRole("button", { name: "Expand diff for src/file.ts" });
  await userEvent.click(addedToggle);
  await vi.waitFor(() =>
    expect(
      screen.container.querySelector('[data-git-history-file-diff="src/added.ts"]'),
    ).not.toBeNull(),
  );
  expect(
    screen
      .getByRole("button", { name: "Collapse diff for src/added.ts" })
      .element()
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(screen.getByTestId("requested-diffs").element().textContent).toBe("src/added.ts");

  await userEvent.click(fileToggle);
  await vi.waitFor(() =>
    expect(
      screen.container.querySelector('[data-git-history-file-diff="src/file.ts"]'),
    ).not.toBeNull(),
  );
  expect(screen.container.querySelectorAll("[data-git-history-file-diff]")).toHaveLength(2);
  expect(screen.getByTestId("requested-diffs").element().textContent).toBe(
    "src/added.ts,src/file.ts",
  );

  await vi.waitFor(() => {
    const diffNodes = screen.container.querySelectorAll(
      "[data-git-history-file-diff] diffs-container",
    );
    expect(diffNodes).toHaveLength(2);
    for (const node of diffNodes) {
      expect(node.shadowRoot?.querySelector("[data-diff]")).not.toBeNull();
    }
  });
  await screen
    .getByTestId("history-list")
    .screenshot({ path: "../../../../.ai/t3-git-history-inline-diff.png" });

  await userEvent.click(screen.getByRole("button", { name: "src/removed.ts", exact: true }));
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Back to history" })).toBeTruthy(),
  );
  await userEvent.click(screen.getByRole("button", { name: "Back to history" }));
  expect(screen.container.querySelectorAll("[data-git-history-file-diff]")).toHaveLength(2);

  await userEvent.click(screen.getByRole("button", { name: "Collapse diff for src/added.ts" }));
  expect(screen.container.querySelector('[data-git-history-file-diff="src/added.ts"]')).toBeNull();
  expect(
    screen.container.querySelector('[data-git-history-file-diff="src/file.ts"]'),
  ).not.toBeNull();
});

it("aligns file names, diff stats, and icon-only status indicators identically and scales with font size", async () => {
  await page.viewport(900, 700);
  await using screen = await render(<ViewHarness />);

  await userEvent.click(screen.getByRole("button", { name: /Commit 0/ }));
  await vi.waitFor(() => expect(screen.container.textContent).toContain("src/moved-edited.ts"));

  const statusTypes = Array.from(
    screen.container.querySelectorAll<HTMLElement>("[data-git-history-status]"),
  ).map((element) => ({
    type: element.dataset.gitHistoryStatus,
    hasIcon: element.querySelector("svg") !== null,
    hasVisibleLabelSpan: element.querySelector("span[aria-hidden]") !== null,
    srOnlyText: element.querySelector(".sr-only")?.textContent,
    text: element.textContent,
  }));
  expect(statusTypes).toEqual([
    {
      type: "new",
      hasIcon: true,
      hasVisibleLabelSpan: false,
      srOnlyText: "Added",
      text: "Added",
    },
    {
      type: "change",
      hasIcon: true,
      hasVisibleLabelSpan: false,
      srOnlyText: "Modified",
      text: "Modified",
    },
    {
      type: "deleted",
      hasIcon: true,
      hasVisibleLabelSpan: false,
      srOnlyText: "Deleted",
      text: "Deleted",
    },
    {
      type: "rename-pure",
      hasIcon: true,
      hasVisibleLabelSpan: false,
      srOnlyText: "Renamed",
      text: "Renamed",
    },
    {
      type: "rename-changed",
      hasIcon: true,
      hasVisibleLabelSpan: false,
      srOnlyText: "Renamed and modified",
      text: "Renamed and modified",
    },
  ]);

  const checkRowMetrics = () => {
    const fileButtons = Array.from(
      screen.container.querySelectorAll<HTMLElement>("[data-git-history-file]"),
    );
    const statGroups = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-git-history-commit] [role="group"]'),
    );
    const statusNodes = Array.from(
      screen.container.querySelectorAll<HTMLElement>("[data-git-history-status]"),
    );
    expect(fileButtons).toHaveLength(5);
    expect(statGroups).toHaveLength(5);
    expect(statusNodes).toHaveLength(5);

    const firstStatRight = statGroups[0]!.getBoundingClientRect().right;
    const firstStatusRight = statusNodes[0]!.getBoundingClientRect().right;
    const firstStatusWidth = statusNodes[0]!.getBoundingClientRect().width;
    for (let index = 0; index < fileButtons.length; index += 1) {
      const fileButton = fileButtons[index]!;
      const statGroup = statGroups[index]!;
      const statusNode = statusNodes[index]!;
      const fileSize = getComputedStyle(fileButton).fontSize;
      const statSize = getComputedStyle(statGroup).fontSize;
      const statusSize = getComputedStyle(statusNode).fontSize;
      expect(statSize).toBe(fileSize);
      expect(statusSize).toBe(fileSize);

      const fileRect = fileButton.getBoundingClientRect();
      const statRect = statGroup.getBoundingClientRect();
      const statusRect = statusNode.getBoundingClientRect();
      expect(
        Math.abs((fileRect.top + fileRect.bottom) / 2 - (statRect.top + statRect.bottom) / 2),
      ).toBeLessThanOrEqual(2);
      expect(
        Math.abs((fileRect.top + fileRect.bottom) / 2 - (statusRect.top + statusRect.bottom) / 2),
      ).toBeLessThanOrEqual(2);
      expect(Math.abs(statRect.right - firstStatRight)).toBeLessThanOrEqual(1);
      expect(Math.abs(statusRect.right - firstStatusRight)).toBeLessThanOrEqual(1);
      expect(Math.abs(statusRect.width - firstStatusWidth)).toBeLessThanOrEqual(1);
      expect(statusRect.width).toBeLessThanOrEqual(Number.parseFloat(statusSize) * 1.5);
    }
    return getComputedStyle(fileButtons[0]!).fontSize;
  };

  const defaultSize = checkRowMetrics();
  const previousRootFontSize = document.documentElement.style.fontSize;
  document.documentElement.style.fontSize = "20px";
  try {
    const scaledSize = checkRowMetrics();
    expect(Number.parseFloat(scaledSize)).toBeGreaterThan(Number.parseFloat(defaultSize));
  } finally {
    document.documentElement.style.fontSize = previousRootFontSize;
  }

  await userEvent.hover(
    screen.container.querySelector('[data-git-history-status="rename-changed"]')!,
  );
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
      "Renamed and modified",
    ),
  );
});

it("keeps the commit search icon visible without overlapping the input on narrow panels", async () => {
  await page.viewport(420, 700);
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  using _fetch = stubGlobal(
    "fetch",
    vi.fn(async () => json({ commits: [commit(1)], hasMore: false, headSha: "a".repeat(40) })),
  );
  const connection: GitHistoryConnection = {
    httpBaseUrl: "https://hub.example/proxy/env/env-1/",
    httpAuthorization: { _tag: "Bearer", token: "test-token" },
  };
  const registry = AtomRegistry.make();
  using _registryCleanup = {
    [Symbol.dispose]: () => registry.dispose(),
  };

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <div style={{ height: 420, width: 320, display: "flex", flexDirection: "column" }}>
        <GitHistoryPanel
          environmentId={EnvironmentId.make("env-history")}
          connection={connection}
          cwd="/repo"
          repositoryName="t3code"
          currentBranch="fork/v0.1.17"
        />
      </div>
    </RegistryContext.Provider>,
  );

  await vi.waitFor(() => expect(screen.container.textContent).toContain("Commit 1"));
  const searchInput = screen.getByRole("textbox", { name: "Search commits" }).element();
  const group = searchInput.closest('[data-slot="input-group"]');
  const icon = group?.querySelector("svg");
  if (group === null || icon === null || icon === undefined) {
    throw new Error("Expected InputGroup with search icon");
  }
  const iconRect = icon.getBoundingClientRect();
  const inputRect = searchInput.getBoundingClientRect();
  const inputTextStart =
    inputRect.left + Number.parseFloat(getComputedStyle(searchInput).paddingInlineStart);
  expect(iconRect.width).toBeGreaterThan(0);
  expect(iconRect.height).toBeGreaterThan(0);
  expect(inputTextStart).toBeGreaterThanOrEqual(iconRect.right);
  expect(inputRect.width).toBeGreaterThan(80);

  const hit = document.elementFromPoint(
    iconRect.left + iconRect.width / 2,
    iconRect.top + iconRect.height / 2,
  );
  expect(hit === icon || icon.contains(hit)).toBe(true);
  await page.screenshot({ path: "../../../../.ai/t3-git-history-narrow-toolbar.png" });
});
