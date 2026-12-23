import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildGitHistoryUrl,
  fetchGitHistory,
  gitHistoryBranchOptions,
  gitHistoryFilesInput,
  mergeGitHistoryCommits,
  parseGitHistoryConfig,
  parseGitHistoryResult,
  windowsForkDesktopGitHistoryActive,
  type GitHistoryConnection,
} from "./gitHistory";

const bearerConnection: GitHistoryConnection = {
  httpBaseUrl: "https://hub.example/proxy/env/env-1/",
  httpAuthorization: { _tag: "Bearer", token: "session-token" },
};

const commit = (sha: string) => ({
  sha,
  subject: `Commit ${sha}`,
  author: "Ada",
  authoredAt: "2026-01-02T03:04:05.000Z",
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Git history settings", () => {
  it("defaults on while keeping an explicit Labs opt-out", () => {
    expect(parseGitHistoryConfig(null)).toEqual({ schemaVersion: 1, enabled: true });
    expect(parseGitHistoryConfig("not json")).toEqual({ schemaVersion: 1, enabled: true });
    expect(parseGitHistoryConfig(JSON.stringify({ enabled: "yes" }))).toEqual({
      schemaVersion: 1,
      enabled: true,
    });
    expect(parseGitHistoryConfig(JSON.stringify({ enabled: false }))).toEqual({
      schemaVersion: 1,
      enabled: false,
    });
    expect(parseGitHistoryConfig(JSON.stringify({ enabled: true }))).toEqual({
      schemaVersion: 1,
      enabled: true,
    });
  });

  it("opens the Windows Fork desktop exception with or without a local environment", () => {
    const bridge = (platform: string, localEnabled: boolean) =>
      ({
        getClientPlatform: () => platform,
        getLocalEnvironmentEnabled: () => localEnabled,
      }) as Window["desktopBridge"];

    expect(windowsForkDesktopGitHistoryActive(bridge("win32", true), "0.1.17-proxy.44")).toBe(true);
    expect(windowsForkDesktopGitHistoryActive(bridge("win32", false), "0.1.17-proxy.44")).toBe(
      true,
    );
    expect(windowsForkDesktopGitHistoryActive(bridge("win32", true), "0.1.17-proxy.44.dev.1")).toBe(
      true,
    );
    expect(windowsForkDesktopGitHistoryActive(bridge("win32", true), "0.1.17")).toBe(false);
    expect(windowsForkDesktopGitHistoryActive(bridge("darwin", true), "0.1.17-proxy.44")).toBe(
      false,
    );
    expect(windowsForkDesktopGitHistoryActive(undefined, "0.1.17-proxy.44")).toBe(false);
  });
});

describe("Git history requests", () => {
  it("keeps the environment's proxy base path instead of falling back to this page's origin", () => {
    expect(buildGitHistoryUrl("https://hub.example/proxy/env/env-1/")).toBe(
      "https://hub.example/proxy/env/env-1/api/git-history",
    );
    expect(buildGitHistoryUrl("http://127.0.0.1:3773/")).toBe(
      "http://127.0.0.1:3773/api/git-history",
    );
  });

  it("posts the worktree, branch, search, offset and pinned tip to the owning environment", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
      return new Response(
        JSON.stringify({
          commits: [commit("a".repeat(40))],
          hasMore: true,
          headSha: "f".repeat(40),
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchGitHistory({
      connection: bearerConnection,
      cwd: "/workspace/repo",
      branch: "dev",
      search: "fix",
      offset: 50,
      headSha: "f".repeat(40),
    });

    expect(result.commits).toHaveLength(1);
    expect(result.hasMore).toBe(true);
    expect(result.headSha).toBe("f".repeat(40));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://hub.example/proxy/env/env-1/api/git-history");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer session-token");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      cwd: "/workspace/repo",
      branch: "dev",
      search: "fix",
      offset: 50,
      headSha: "f".repeat(40),
    });
  });

  it("names an old server instead of reporting an empty history", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 404 })),
    );
    await expect(
      fetchGitHistory({ connection: bearerConnection, cwd: "/workspace/repo" }),
    ).rejects.toMatchObject({ code: "unsupported" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 401 })),
    );
    await expect(
      fetchGitHistory({ connection: bearerConnection, cwd: "/workspace/repo" }),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("uses the server error body before the HTTP status", async () => {
    const failure = (status: number, error: string) =>
      vi.fn(async () => new Response(JSON.stringify({ error }), { status }));

    vi.stubGlobal("fetch", failure(404, "branch_not_found"));
    await expect(
      fetchGitHistory({ connection: bearerConnection, cwd: "/workspace/repo", branch: "gone" }),
    ).rejects.toMatchObject({ code: "branch-not-found" });

    vi.stubGlobal("fetch", failure(409, "snapshot_not_found"));
    await expect(
      fetchGitHistory({
        connection: bearerConnection,
        cwd: "/workspace/repo",
        headSha: "a".repeat(40),
      }),
    ).rejects.toMatchObject({ code: "snapshot-not-found" });

    vi.stubGlobal("fetch", failure(403, "workspace_not_allowed"));
    await expect(
      fetchGitHistory({ connection: bearerConnection, cwd: "/workspace/repo" }),
    ).rejects.toMatchObject({ code: "workspace-not-allowed" });

    vi.stubGlobal("fetch", failure(403, "insufficient_scope"));
    await expect(
      fetchGitHistory({ connection: bearerConnection, cwd: "/workspace/repo" }),
    ).rejects.toMatchObject({ code: "unauthorized" });

    vi.stubGlobal("fetch", failure(429, "rate_limited"));
    await expect(
      fetchGitHistory({ connection: bearerConnection, cwd: "/workspace/repo" }),
    ).rejects.toMatchObject({ code: "rate-limited" });

    vi.stubGlobal("fetch", failure(413, "history_too_large"));
    await expect(
      fetchGitHistory({ connection: bearerConnection, cwd: "/workspace/repo" }),
    ).rejects.toMatchObject({ code: "too-large" });

    vi.stubGlobal("fetch", failure(504, "timeout"));
    await expect(
      fetchGitHistory({ connection: bearerConnection, cwd: "/workspace/repo" }),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("refuses a connection type that cannot sign this request", async () => {
    await expect(
      fetchGitHistory({
        connection: {
          httpBaseUrl: "https://relay.example/",
          httpAuthorization: { _tag: "Dpop", accessToken: "token" },
        },
        cwd: "/workspace/repo",
      }),
    ).rejects.toMatchObject({ code: "unsupported-auth" });
  });

  it("forwards cancellation to the fetch abort signal", async () => {
    let requestSignal: AbortSignal | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init.signal ?? null;
            init.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      ),
    );
    const controller = new AbortController();
    const pending = fetchGitHistory({
      connection: bearerConnection,
      cwd: "/workspace/repo",
      signal: controller.signal,
    });
    expect(requestSignal).not.toBeNull();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("Git history pages", () => {
  it("validates the response shape", () => {
    const result = parseGitHistoryResult({
      commits: [commit("b".repeat(40))],
      hasMore: false,
      headSha: "f".repeat(40),
    });
    expect(result.commits[0]?.sha).toBe("b".repeat(40));
    expect(result.headSha).toBe("f".repeat(40));
    expect(parseGitHistoryResult({ commits: [], hasMore: false })).toMatchObject({
      headSha: null,
    });
    expect(() => parseGitHistoryResult({ commits: [{}], hasMore: false })).toThrow();
    expect(() => parseGitHistoryResult({ commits: [], hasMore: "no" })).toThrow();
    expect(() => parseGitHistoryResult({ commits: [], hasMore: false, headSha: 42 })).toThrow();
    expect(() => parseGitHistoryResult({ commits: [], hasMore: false, headSha: "   " })).toThrow();
  });

  it("deduplicates commits that moved between page loads", () => {
    const first = commit("c".repeat(40));
    const second = commit("d".repeat(40));
    expect(mergeGitHistoryCommits([first], [first, second])).toEqual([first, second]);
  });

  it("keeps local and remote branches with the same name distinct", () => {
    const options = gitHistoryBranchOptions([
      {
        name: "origin/release",
        isRemote: false,
        upstreamRef: "refs/heads/origin/release",
      },
      {
        name: "origin/release",
        isRemote: true,
        remoteName: "origin",
        upstreamRef: "refs/remotes/origin/release",
      },
    ]);

    expect(options).toEqual([
      { value: "refs/heads/origin/release", label: "refs/heads/origin/release" },
      { value: "refs/remotes/origin/release", label: "refs/remotes/origin/release" },
    ]);
  });

  it("builds full refs from remote flags and keeps old short-name refs working", () => {
    expect(
      gitHistoryBranchOptions([
        { name: "main", isRemote: false, upstreamRef: "refs/remotes/origin/main" },
      ]),
    ).toEqual([{ value: "refs/heads/main", label: "main" }]);

    expect(
      gitHistoryBranchOptions([
        { name: "origin/main", isRemote: true, remoteName: "origin" },
        { name: "feature", isRemote: false },
      ]),
    ).toEqual([
      { value: "refs/remotes/origin/main", label: "origin/main" },
      { value: "refs/heads/feature", label: "feature" },
    ]);

    expect(
      gitHistoryBranchOptions([{ name: "legacy" }, { name: "legacy" }, { name: "other" }]),
    ).toEqual([
      { value: "legacy", label: "legacy" },
      { value: "other", label: "other" },
    ]);
  });

  it("asks for a commit's files only after it is expanded", () => {
    const input = { cwd: "/workspace/repo", commitSha: "e".repeat(40), ignoreWhitespace: false };
    expect(gitHistoryFilesInput(false, input)).toBeNull();
    expect(gitHistoryFilesInput(true, input)).toEqual({
      ...input,
      metadataOnly: true,
    });
  });
});
