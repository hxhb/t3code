import { joinBasePathname } from "@t3tools/shared/proxyBasePath";
import type { ReviewDiffPreviewInput } from "@t3tools/contracts/review";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { APP_VERSION } from "../branding";
import { subscribeLocalStorageKey } from "../hooks/useLocalStorage";
import { useStableCallback } from "../hooks/useStableCallback";

/** Where the Labs toggle lives. Local to this browser, like the other Fork display settings. */
const GIT_HISTORY_STORAGE_KEY = "t3code:git-history:v1";

const LOCAL_STORAGE_CHANGE_EVENT = "t3code:local_storage_change";
const GIT_HISTORY_PATH = "/api/git-history";
const GIT_HISTORY_TIMEOUT_MS = 20_000;
const GIT_HISTORY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const GIT_HISTORY_MAX_ERROR_BODY_CHARS = 16 * 1024;

/** The Add-surface menu's label, translated by the Fork catalog. */
export const GIT_HISTORY_LABEL = msg`History`;
/**
 * A Windows Fork desktop may try Git history outside a Hub page, including a remote environment.
 * (`APP_VERSION` with `-proxy.` keeps upstream builds and the plain web page out.)
 */
export function windowsForkDesktopGitHistoryActive(
  bridge: Window["desktopBridge"] = typeof window === "undefined"
    ? undefined
    : window.desktopBridge,
  appVersion: string = APP_VERSION,
): boolean {
  return (
    bridge !== undefined &&
    typeof bridge.getClientPlatform === "function" &&
    bridge.getClientPlatform() === "win32" &&
    appVersion.includes("-proxy.")
  );
}

export interface GitHistoryConnection {
  readonly httpBaseUrl: string;
  readonly httpAuthorization:
    | { readonly _tag: "Bearer"; readonly token: string }
    | { readonly _tag: "Dpop"; readonly accessToken: string }
    | null;
}

export interface GitHistoryCommit {
  readonly sha: string;
  readonly subject: string;
  readonly author: string;
  readonly authoredAt: string;
}

export interface GitHistoryResult {
  readonly commits: ReadonlyArray<GitHistoryCommit>;
  readonly hasMore: boolean;
  /** The tip the page was read at, when the server reports it. Old servers omit it. */
  readonly headSha: string | null;
}

export type GitHistoryStatus = "idle" | "loading" | "refreshing" | "loading-more";
export type GitHistoryErrorMode = "reset" | "more";

export interface GitHistoryPager {
  readonly commits: ReadonlyArray<GitHistoryCommit>;
  readonly hasMore: boolean;
  readonly loaded: boolean;
  readonly status: GitHistoryStatus;
  readonly error: GitHistoryErrorCode | null;
  readonly errorMode: GitHistoryErrorMode | null;
  readonly refresh: () => void;
  readonly loadMore: () => void;
  readonly retry: () => void;
}

export const GitHistoryErrorCode = Schema.Literals([
  "not-connected",
  "unsupported-auth",
  "unauthorized",
  "unsupported",
  "branch-not-found",
  "snapshot-not-found",
  "workspace-not-allowed",
  "rate-limited",
  "too-large",
  "not-a-repository",
  "invalid-branch",
  "invalid-response",
  "timeout",
  "request-failed",
]);
export type GitHistoryErrorCode = typeof GitHistoryErrorCode.Type;

const SERVER_ERROR_CODES: Readonly<Record<string, GitHistoryErrorCode>> = {
  branch_not_found: "branch-not-found",
  snapshot_not_found: "snapshot-not-found",
  workspace_not_allowed: "workspace-not-allowed",
  rate_limited: "rate-limited",
  history_too_large: "too-large",
  not_a_repository: "not-a-repository",
  unsupported_vcs: "not-a-repository",
  invalid_branch: "invalid-branch",
  insufficient_scope: "unauthorized",
  unauthorized: "unauthorized",
  timeout: "timeout",
};

export class GitHistoryRequestError extends Schema.TaggedError<GitHistoryRequestError>()(
  "GitHistoryRequestError",
  { code: GitHistoryErrorCode },
) {}

const isGitHistoryRequestError = Schema.is(GitHistoryRequestError);

export interface GitHistoryConfig {
  readonly schemaVersion: 1;
  readonly enabled: boolean;
}

const DEFAULT_GIT_HISTORY_CONFIG: GitHistoryConfig = {
  schemaVersion: 1,
  enabled: true,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseGitHistoryConfig(raw: string | null): GitHistoryConfig {
  if (raw === null) return DEFAULT_GIT_HISTORY_CONFIG;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_GIT_HISTORY_CONFIG;
  }
  if (!isRecord(parsed)) return DEFAULT_GIT_HISTORY_CONFIG;
  return { schemaVersion: 1, enabled: parsed.enabled !== false };
}

const readRawConfig = (): string | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(GIT_HISTORY_STORAGE_KEY);
  } catch {
    return null;
  }
};

function readGitHistoryConfig(): GitHistoryConfig {
  return parseGitHistoryConfig(readRawConfig());
}

const notifyLocalStorageChange = (): void => {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent(LOCAL_STORAGE_CHANGE_EVENT, {
        detail: { key: GIT_HISTORY_STORAGE_KEY },
      }),
    );
  } catch {
    // A window without CustomEvent support keeps same-tab subscribers stale until the next write.
  }
};

export function updateGitHistoryConfig(
  updater: (config: GitHistoryConfig) => GitHistoryConfig,
): void {
  const next = updater(readGitHistoryConfig());
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(
        GIT_HISTORY_STORAGE_KEY,
        JSON.stringify({ schemaVersion: 1, enabled: next.enabled === true }),
      );
    } catch {
      // Quota or blocked storage leaves the previous setting in place.
    }
  }
  notifyLocalStorageChange();
}

export function useGitHistoryConfig(): GitHistoryConfig {
  const raw = useSyncExternalStore(
    (onChange) => subscribeLocalStorageKey(GIT_HISTORY_STORAGE_KEY, onChange),
    readRawConfig,
    () => null,
  );
  return parseGitHistoryConfig(raw);
}

/** The owning environment's base path, never this page's origin, so history stays on that machine. */
export function buildGitHistoryUrl(httpBaseUrl: string): string {
  const url = new URL(httpBaseUrl);
  url.pathname = joinBasePathname(url.pathname, GIT_HISTORY_PATH);
  url.search = "";
  url.hash = "";
  return url.toString();
}

function parseCommit(value: unknown): GitHistoryCommit {
  if (!isRecord(value)) throw new GitHistoryRequestError({ code: "invalid-response" });
  const { sha, subject, author, authoredAt } = value;
  if (
    typeof sha !== "string" ||
    sha.trim() === "" ||
    typeof subject !== "string" ||
    typeof author !== "string" ||
    typeof authoredAt !== "string" ||
    authoredAt.trim() === ""
  ) {
    throw new GitHistoryRequestError({ code: "invalid-response" });
  }
  return { sha: sha.trim(), subject, author, authoredAt };
}

export function parseGitHistoryResult(value: unknown): GitHistoryResult {
  if (!isRecord(value) || !Array.isArray(value.commits) || typeof value.hasMore !== "boolean") {
    throw new GitHistoryRequestError({ code: "invalid-response" });
  }
  const headSha = value.headSha;
  if (
    headSha !== undefined &&
    headSha !== null &&
    (typeof headSha !== "string" || headSha.trim() === "")
  ) {
    throw new GitHistoryRequestError({ code: "invalid-response" });
  }
  return {
    commits: value.commits.map(parseCommit),
    hasMore: value.hasMore,
    headSha: typeof headSha === "string" ? headSha.trim() : null,
  };
}

/** New commits can arrive between pages; a SHA already shown keeps its first position. */
export function mergeGitHistoryCommits(
  existing: ReadonlyArray<GitHistoryCommit>,
  incoming: ReadonlyArray<GitHistoryCommit>,
): ReadonlyArray<GitHistoryCommit> {
  const seen = new Set(existing.map((commit) => commit.sha));
  const merged = [...existing];
  for (const commit of incoming) {
    if (seen.has(commit.sha)) continue;
    seen.add(commit.sha);
    merged.push(commit);
  }
  return merged;
}

export interface GitHistoryBranchRef {
  readonly name: string;
  readonly isRemote?: boolean | undefined;
  readonly remoteName?: string | undefined;
  readonly upstreamRef?: string | undefined;
}

export interface GitHistoryBranchOption {
  readonly value: string;
  readonly label: string;
}

const fullBranchRef = (ref: GitHistoryBranchRef): string => {
  if (ref.name.startsWith("refs/heads/") || ref.name.startsWith("refs/remotes/")) return ref.name;
  if (ref.isRemote === true || (ref.isRemote === undefined && ref.remoteName !== undefined)) {
    return `refs/remotes/${ref.name}`;
  }
  if (ref.isRemote === false) return `refs/heads/${ref.name}`;
  if (ref.upstreamRef?.startsWith("refs/heads/")) return ref.upstreamRef;
  return ref.name;
};

/**
 * Full refs keep a local `origin/release` distinct from `refs/remotes/origin/release`. Old
 * servers that send only `name` keep their short-name behavior.
 */
export function gitHistoryBranchOptions(
  refs: ReadonlyArray<GitHistoryBranchRef>,
): ReadonlyArray<GitHistoryBranchOption> {
  const optionsByValue = new Map<string, GitHistoryBranchOption>();
  for (const ref of refs) {
    const value = fullBranchRef(ref);
    if (!optionsByValue.has(value)) optionsByValue.set(value, { value, label: ref.name });
  }
  const options = [...optionsByValue.values()];
  const labelCounts = new Map<string, number>();
  for (const option of options) {
    labelCounts.set(option.label, (labelCounts.get(option.label) ?? 0) + 1);
  }
  return options.map((option) =>
    (labelCounts.get(option.label) ?? 0) > 1 ? { ...option, label: option.value } : option,
  );
}

/** A collapsed commit reads no files; expanding it is the only way to ask the review RPC. */
export function gitHistoryFilesInput(
  expanded: boolean,
  input: { readonly cwd: string; readonly commitSha: string; readonly ignoreWhitespace: boolean },
): ReviewDiffPreviewInput | null {
  return expanded
    ? {
        cwd: input.cwd,
        commitSha: input.commitSha,
        ignoreWhitespace: input.ignoreWhitespace,
        metadataOnly: true,
      }
    : null;
}

function requestCredentials(url: string): RequestCredentials {
  if (typeof window === "undefined") return "include";
  try {
    return new URL(url).origin === window.location.origin ? "include" : "omit";
  } catch {
    return "include";
  }
}

async function readServerError(response: Response): Promise<GitHistoryErrorCode | null> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return null;
  }
  if (text.length === 0 || text.length > GIT_HISTORY_MAX_ERROR_BODY_CHARS) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(body) || typeof body.error !== "string") return null;
  return SERVER_ERROR_CODES[body.error] ?? null;
}

async function requestErrorForResponse(response: Response): Promise<GitHistoryRequestError> {
  const serverCode = await readServerError(response);
  if (serverCode !== null) return new GitHistoryRequestError({ code: serverCode });
  if (response.status === 401 || response.status === 403) {
    return new GitHistoryRequestError({ code: "unauthorized" });
  }
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    return new GitHistoryRequestError({ code: "unsupported" });
  }
  if (response.status === 413) {
    return new GitHistoryRequestError({ code: "too-large" });
  }
  if (response.status === 429) {
    return new GitHistoryRequestError({ code: "rate-limited" });
  }
  if (response.status === 504) {
    return new GitHistoryRequestError({ code: "timeout" });
  }
  return new GitHistoryRequestError({ code: "request-failed" });
}

export async function fetchGitHistory(input: {
  readonly connection: GitHistoryConnection;
  readonly cwd: string;
  readonly branch?: string;
  readonly search?: string;
  readonly offset?: number;
  readonly headSha?: string;
  readonly signal?: AbortSignal;
}): Promise<GitHistoryResult> {
  const authorization = input.connection.httpAuthorization;
  if (authorization?._tag === "Dpop")
    throw new GitHistoryRequestError({ code: "unsupported-auth" });

  const url = buildGitHistoryUrl(input.connection.httpBaseUrl);
  const headers = new Headers({ "content-type": "application/json" });
  if (authorization?._tag === "Bearer") {
    headers.set("authorization", `Bearer ${authorization.token}`);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, GIT_HISTORY_TIMEOUT_MS);
  const abortFromCaller = () => controller.abort();
  input.signal?.addEventListener("abort", abortFromCaller, { once: true });

  let result: GitHistoryResult | null = null;
  let failure: unknown = null;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      credentials: requestCredentials(url),
      body: JSON.stringify({
        cwd: input.cwd,
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(input.search === undefined ? {} : { search: input.search }),
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
      }),
      signal: controller.signal,
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok) throw await requestErrorForResponse(response);

    const text = await response.text();
    if (text.length > GIT_HISTORY_MAX_RESPONSE_BYTES) {
      throw new GitHistoryRequestError({ code: "invalid-response" });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new GitHistoryRequestError({ code: "invalid-response" });
    }
    result = parseGitHistoryResult(body);
  } catch (cause) {
    failure = cause;
  }
  clearTimeout(timer);
  input.signal?.removeEventListener("abort", abortFromCaller);

  if (failure !== null) {
    if (isGitHistoryRequestError(failure)) throw failure;
    // A caller cancellation is not an error worth showing; the request is simply replaced.
    if (input.signal?.aborted === true) throw failure;
    if (timedOut) throw new GitHistoryRequestError({ code: "timeout" });
    throw new GitHistoryRequestError({ code: "request-failed" });
  }
  return result!;
}

function gitHistoryErrorCode(cause: unknown): GitHistoryErrorCode {
  return isGitHistoryRequestError(cause) ? cause.code : "request-failed";
}

/**
 * One page at a time, on demand: opening reads the first page, Load more appends the next, and a
 * branch or search key change starts over. A second Load more while one is in flight is ignored.
 */
export function useGitHistoryPager(input: {
  readonly key: string;
  readonly enabled: boolean;
  readonly loadPage: (input: {
    readonly offset: number;
    readonly headSha?: string;
    readonly signal: AbortSignal;
  }) => Promise<GitHistoryResult>;
}): GitHistoryPager {
  const [page, setPage] = useState<{
    readonly key: string;
    readonly commits: ReadonlyArray<GitHistoryCommit>;
    readonly hasMore: boolean;
    readonly headSha: string | null;
    readonly nextOffset: number;
  } | null>(null);
  const [progress, setProgress] = useState<{
    readonly key: string;
    readonly status: GitHistoryStatus;
    readonly error: GitHistoryErrorCode | null;
    readonly errorMode: GitHistoryErrorMode | null;
  }>({ key: input.key, status: "loading", error: null, errorMode: null });
  const requestRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(false);
  const loadPage = useStableCallback(input.loadPage);

  const load = useStableCallback((mode: "reset" | "more", key: string) => {
    async function run(nextMode: "reset" | "more", nextKey: string): Promise<void> {
      if (!input.enabled) return;
      const currentPage = page?.key === nextKey ? page : null;
      if (
        nextMode === "more" &&
        (loadingRef.current || currentPage === null || !currentPage.hasMore)
      ) {
        return;
      }

      const requestId = ++requestRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      loadingRef.current = true;
      const currentKey = nextKey;
      const offset = nextMode === "more" && currentPage !== null ? currentPage.nextOffset : 0;
      const headSha = nextMode === "more" ? (currentPage?.headSha ?? null) : null;

      setProgress({
        key: nextKey,
        status:
          nextMode === "more" ? "loading-more" : currentPage === null ? "loading" : "refreshing",
        error: null,
        errorMode: null,
      });

      let result: GitHistoryResult | null = null;
      let failure: unknown = null;
      try {
        result = await loadPage({
          offset,
          ...(headSha === null ? {} : { headSha }),
          signal: controller.signal,
        });
      } catch (cause) {
        failure = cause;
      }
      if (requestId !== requestRef.current) return;
      loadingRef.current = false;
      if (controller.signal.aborted) return;
      if (failure !== null) {
        const code = gitHistoryErrorCode(failure);
        if (code === "snapshot-not-found" && nextMode === "more") {
          // A page snapshot expired; read the latest tip once instead of retrying the stale SHA.
          void run("reset", nextKey);
          return;
        }
        setProgress({
          key: nextKey,
          status: "idle",
          error: code,
          errorMode: nextMode === "more" ? "more" : "reset",
        });
      } else if (result !== null) {
        setPage((previous) => {
          const base = nextMode === "more" && previous?.key === currentKey ? previous : null;
          return {
            key: currentKey,
            commits: base ? mergeGitHistoryCommits(base.commits, result.commits) : result.commits,
            hasMore: result.hasMore,
            headSha: base?.headSha ?? result.headSha,
            nextOffset: (base?.nextOffset ?? 0) + result.commits.length,
          };
        });
        setProgress({ key: nextKey, status: "idle", error: null, errorMode: null });
      }
    }

    return run(mode, key);
  });

  // StrictMode runs this effect twice; the cleanup runs before the deferred read, so the first
  // mount only cancels its microtask and exactly one request leaves the second mount.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server owns the first page for a key this hook cannot compute
  useEffect(() => {
    if (!input.enabled) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void load("reset", input.key);
    });
    return () => {
      cancelled = true;
      requestRef.current += 1;
      loadingRef.current = false;
      abortRef.current?.abort();
    };
  }, [input.enabled, input.key, load]);

  const visible = page?.key === input.key ? page : null;
  const currentProgress =
    progress.key === input.key
      ? progress
      : { key: input.key, status: "loading" as const, error: null, errorMode: null };
  const retry = useStableCallback(() => {
    const mode =
      progress.key === input.key && progress.errorMode === "more" && page?.key === input.key
        ? "more"
        : "reset";
    void load(mode, input.key);
  });
  return {
    commits: visible?.commits ?? [],
    hasMore: visible?.hasMore ?? false,
    loaded: visible !== null,
    status: currentProgress.status,
    error: currentProgress.error,
    errorMode: currentProgress.errorMode,
    refresh: () => void load("reset", input.key),
    loadMore: () => void load("more", input.key),
    retry,
  };
}
