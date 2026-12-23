import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type ReviewDiffFileStat } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { StrictMode, useLayoutEffect, useRef, useState, type UIEvent } from "react";
import { AtomRegistry } from "effect/reactivity";

import "~/index.css";
import { act, render, stubGlobal } from "../../test/render";
import { getRenderablePatch } from "~/lib/diffRendering";
import {
  GitHistoryCommitRowView,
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
    "git-history-test",
  );

  return (
    <div style={{ position: "relative", height: 320, width: 720 }}>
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
            files={[file]}
            filesLoading={false}
            filesError={null}
            onToggle={() => setExpanded((value) => !value)}
            onPreviewFile={(selectedCommit, selectedFile) => {
              if (listRef.current !== null) listScrollTopRef.current = listRef.current.scrollTop;
              setPreview({ commit: selectedCommit, file: selectedFile });
            }}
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
  await screen
    .getByTestId("history-list")
    .screenshot({ path: "../../../../.ai/t3-git-history-expanded.png" });

  const list = screen.getByTestId("history-list").element();
  list.scrollTop = 20;
  expect(list.scrollTop).toBeGreaterThan(0);

  await userEvent.click(screen.getByRole("button", { name: /src\/file\.ts/ }));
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
