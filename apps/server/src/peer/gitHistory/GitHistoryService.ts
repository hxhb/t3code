import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { VcsRepositoryDetectionError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import { isFilesystemRoot } from "../../worktreesDirectory.ts";

const GIT_HISTORY_PAGE_SIZE = 50;
const GIT_HISTORY_MAX_OFFSET = 10_000_000;
const GIT_HISTORY_MAX_SEARCH_LENGTH = 256;
const GIT_HISTORY_MAX_SUBJECT_LENGTH = 2_000;
const GIT_HISTORY_SEARCH_CONCURRENCY = 2;

const MAX_BRANCH_LENGTH = 1_024;
const MAX_CWD_LENGTH = 4_096;
const MAX_AUTHOR_LENGTH = 512;
const MAX_REMOTE_NAMES_BYTES = 64 * 1024;
const RATE_LIMIT_CAPACITY = 30;
const RATE_LIMIT_REFILL_PER_SECOND = 5;
const RATE_LIMIT_BUCKET_LIMIT = 4_096;
const RATE_LIMIT_BUCKET_TTL_MS = 10 * 60_000;

const MAX_PAGE_OUTPUT_BYTES = 2 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 15_000;
const SEARCH_TIMEOUT_MS = 20_000;

const FULL_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

export const GitHistoryRequest = Schema.Struct({
  cwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_CWD_LENGTH)),
  branch: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_BRANCH_LENGTH))),
  headSha: Schema.optional(Schema.String.check(Schema.isPattern(FULL_SHA_PATTERN))),
  search: Schema.optional(Schema.String.check(Schema.isMaxLength(GIT_HISTORY_MAX_SEARCH_LENGTH))),
  offset: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: GIT_HISTORY_MAX_OFFSET })),
  ),
});
export type GitHistoryRequest = typeof GitHistoryRequest.Type;

interface GitHistoryCommit {
  readonly sha: string;
  readonly subject: string;
  readonly author: string;
  readonly authoredAt: string;
}

interface GitHistoryResult {
  readonly commits: ReadonlyArray<GitHistoryCommit>;
  readonly hasMore: boolean;
  readonly headSha: string | null;
}

const GitHistoryFailureReason = Schema.Literals([
  "workspace_not_allowed",
  "not_a_repository",
  "unsupported_vcs",
  "invalid_branch",
  "branch_not_found",
  "snapshot_not_found",
  "history_too_large",
  "rate_limited",
  "git_failed",
]);

export class GitHistoryError extends Schema.TaggedError<GitHistoryError>()("GitHistoryError", {
  reason: GitHistoryFailureReason,
  retryAfterSeconds: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Git history request failed: ${this.reason}`;
  }
}

export class GitHistoryService extends Context.Service<
  GitHistoryService,
  {
    readonly read: (
      input: GitHistoryRequest,
      options?: { readonly callerId?: string },
    ) => Effect.Effect<GitHistoryResult, GitHistoryError>;
  }
>()("t3/peer/gitHistory/GitHistoryService") {}

interface RateLimitBucket {
  tokens: number;
  updatedAt: number;
}

const truncate = (value: string, maxLength: number): string =>
  value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;

/** A short branch name, or a remote-tracking name such as `origin/main`, without Git revision syntax. */
const isValidShortBranchName = (branch: string): boolean => {
  if (branch.length === 0 || branch.length > MAX_BRANCH_LENGTH) return false;
  if (branch === "HEAD") return true;
  if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/")) return false;
  if (branch.endsWith(".") || branch.endsWith(".lock")) return false;
  if (branch.includes("..") || branch.includes("@{")) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/u.test(branch)) return false;
  return branch
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        !segment.startsWith(".") &&
        !segment.endsWith(".lock"),
    );
};

interface BranchSelection {
  readonly ref: string;
  readonly kind: "heads" | "remotes" | "auto";
}

const normalizeBranch = (branch: string): BranchSelection | null => {
  const trimmed = branch.trim();
  if (trimmed.startsWith("refs/heads/")) {
    const short = trimmed.slice("refs/heads/".length);
    return isValidShortBranchName(short) ? { ref: short, kind: "heads" } : null;
  }
  if (trimmed.startsWith("refs/remotes/")) {
    const short = trimmed.slice("refs/remotes/".length);
    return isValidShortBranchName(short) ? { ref: short, kind: "remotes" } : null;
  }
  if (trimmed.startsWith("refs/")) return null;
  return isValidShortBranchName(trimmed) ? { ref: trimmed, kind: "auto" } : null;
};

interface ParsedCommit {
  readonly sha: string;
  readonly subject: string;
  readonly author: string;
  readonly authoredAt: string;
}

const GIT_LOG_ARGS = [
  "log",
  "-z",
  "--no-notes",
  "--no-show-signature",
  "--encoding=UTF-8",
  "--format=%H%x00%s%x00%an%x00%aI",
] as const;

const parseCommitRecord = (
  sha: string,
  subject: string,
  author: string,
  authoredAt: string,
): ParsedCommit | null => {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(sha)) return null;
  if (!/^\d{4}-\d{2}-\d{2}T/u.test(authoredAt)) return null;
  return { sha, subject, author, authoredAt };
};

const parseLog = (stdout: string, truncated: boolean): ReadonlyArray<ParsedCommit> | null => {
  if (truncated) return null;
  if (stdout.length > 0 && !stdout.endsWith("\0")) return null;
  const fields = stdout.split("\0");
  const completeFieldCount = fields.length - 1;
  const commits: Array<ParsedCommit> = [];
  for (let index = 0; index + 3 < completeFieldCount; index += 4) {
    const sha = fields[index] ?? "";
    const subject = fields[index + 1] ?? "";
    const author = fields[index + 2] ?? "";
    const authoredAt = fields[index + 3] ?? "";
    const commit = parseCommitRecord(sha, subject, author, authoredAt);
    if (commit === null) return null;
    commits.push(commit);
  }
  return commits;
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const clock = yield* Clock.Clock;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  // Searches are the only long-running history operation; capping them leaves the rest of the
  // foreground Git pool available even when several clients search at once.
  const searchSlots = yield* Semaphore.make(GIT_HISTORY_SEARCH_CONCURRENCY);

  const rateLimitBuckets = new Map<string, RateLimitBucket>();
  let rateLimitRequests = 0;
  const takeRateLimit = Effect.fnUntraced(function* (callerId: string | undefined) {
    const now = yield* clock.currentTimeMillis;
    const key = callerId === undefined || callerId.length === 0 ? "anonymous" : callerId;
    const existing = rateLimitBuckets.get(key);
    const bucket =
      existing === undefined
        ? { tokens: RATE_LIMIT_CAPACITY, updatedAt: now }
        : {
            tokens: Math.min(
              RATE_LIMIT_CAPACITY,
              existing.tokens +
                (Math.max(0, now - existing.updatedAt) / 1_000) * RATE_LIMIT_REFILL_PER_SECOND,
            ),
            updatedAt: now,
          };
    rateLimitBuckets.set(key, bucket);
    rateLimitRequests += 1;
    if (rateLimitRequests % 256 === 0 || rateLimitBuckets.size > RATE_LIMIT_BUCKET_LIMIT) {
      for (const [candidate, value] of rateLimitBuckets) {
        if (now - value.updatedAt > RATE_LIMIT_BUCKET_TTL_MS) rateLimitBuckets.delete(candidate);
      }
    }
    if (bucket.tokens < 1) {
      return yield* new GitHistoryError({
        reason: "rate_limited",
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((1 - bucket.tokens) / RATE_LIMIT_REFILL_PER_SECOND),
        ),
      });
    }
    bucket.tokens -= 1;
  });

  const canonicalizePath = (value: string) => {
    const resolvedPath = path.resolve(value);
    return fileSystem.realPath(resolvedPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(resolvedPath)
            : Effect.fail(
                new VcsRepositoryDetectionError({
                  operation: "GitHistoryService.assertWorkspaceBoundCwd.canonicalizePath",
                  cwd: resolvedPath,
                  detail: "Failed to resolve a path while validating the git history workspace.",
                  cause,
                }),
              ),
      }),
    );
  };

  const assertWorkspaceBoundCwd = Effect.fn("GitHistoryService.assertWorkspaceBoundCwd")(function* (
    cwd: string,
  ) {
    const [candidate, workspaceRoot, home] = yield* Effect.all([
      canonicalizePath(cwd),
      canonicalizePath(config.cwd),
      canonicalizePath(homeDirectory),
    ]).pipe(
      Effect.mapError((cause) => new GitHistoryError({ reason: "workspace_not_allowed", cause })),
    );
    // Registered projects, tracked folders, and worktrees are the authoritative bound.
    if (yield* knownWorkspaces.contains(candidate)) return;
    // The launch directory is only a fallback for unregistered repositories. A packaged desktop
    // starts in the home directory, and a service can start at a filesystem root; neither is a
    // workspace-wide grant, so paths there must be registered above.
    const launchDirectoryIsTooBroad =
      isFilesystemRoot(workspaceRoot, path) ||
      isFilesystemRoot(home, path) ||
      KnownWorkspaces.isWithinRoot(path, home, workspaceRoot);
    if (
      !launchDirectoryIsTooBroad &&
      KnownWorkspaces.isWithinRoot(path, candidate, workspaceRoot)
    ) {
      return;
    }
    return yield* new GitHistoryError({ reason: "workspace_not_allowed" });
  });

  const runGit = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly allowNonZeroExit?: boolean;
      readonly maxOutputBytes?: number;
      readonly timeoutMs?: number;
    },
  ) =>
    git
      .execute({
        operation,
        cwd,
        args,
        ...(options?.allowNonZeroExit === undefined
          ? {}
          : { allowNonZeroExit: options.allowNonZeroExit }),
        ...(options?.maxOutputBytes === undefined
          ? {}
          : { maxOutputBytes: options.maxOutputBytes }),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new GitHistoryError({
              reason: "git_failed",
              cause,
            }),
        ),
      );

  const searchPage = Effect.fn("GitHistoryService.searchPage")(function* (
    cwd: string,
    ref: string,
    offset: number,
    needle: string,
  ) {
    const decoder = new TextDecoder();
    const stop = yield* Deferred.make<void>();
    const target = offset + GIT_HISTORY_PAGE_SIZE + 1;
    const page: Array<ParsedCommit> = [];
    let pending = "";
    let fields: Array<string> = [];
    let matched = 0;
    let malformed = false;
    let stopped = false;

    const stopReading = () => {
      if (stopped) return;
      stopped = true;
      Deferred.doneUnsafe(stop, Exit.void);
    };

    const consume = (text: string) => {
      if (stopped) return;
      pending += text;
      const parts = pending.split("\0");
      pending = parts.pop() ?? "";
      fields.push(...parts);
      while (fields.length >= 4) {
        const sha = fields[0] ?? "";
        const subject = fields[1] ?? "";
        const author = fields[2] ?? "";
        const authoredAt = fields[3] ?? "";
        fields = fields.slice(4);
        const commit = parseCommitRecord(sha, subject, author, authoredAt);
        if (commit === null) {
          malformed = true;
          stopReading();
          return;
        }
        const matches =
          commit.sha.toLowerCase().includes(needle) ||
          commit.subject.toLowerCase().includes(needle) ||
          commit.author.toLowerCase().includes(needle);
        if (!matches) continue;
        matched += 1;
        if (matched > offset && page.length < GIT_HISTORY_PAGE_SIZE) page.push(commit);
        if (matched >= target) {
          stopReading();
          return;
        }
      }
    };

    const execution = vcsProcess
      .run({
        operation: "GitHistoryService.search",
        command: "git",
        args: ["-C", cwd, ...GIT_LOG_ARGS, ref, "--"],
        cwd,
        spawnCwd: process.cwd(),
        allowNonZeroExit: true,
        // The matches are parsed from the stream, so the buffered copy is unused. Dropping it
        // keeps memory bounded while a sparse query scans a large history; the time budget below
        // remains the scan limit.
        maxOutputBytes: 0,
        outputMode: "truncate",
        timeoutMs: SEARCH_TIMEOUT_MS,
        onStdoutChunk: (chunk) => consume(decoder.decode(chunk, { stream: true })),
      })
      .pipe(
        Effect.map((output) => ({ _tag: "done" as const, output })),
        Effect.mapError((cause) => new GitHistoryError({ reason: "git_failed", cause })),
      );
    const outcome = yield* Effect.raceFirst(
      execution,
      Deferred.await(stop).pipe(Effect.map(() => ({ _tag: "stopped" as const }))),
    );

    if (malformed) {
      return yield* new GitHistoryError({
        reason: "git_failed",
        cause: new Error("Could not parse git history."),
      });
    }
    if (outcome._tag === "stopped") {
      return {
        commits: page.map((commit) => ({
          sha: commit.sha,
          subject: truncate(commit.subject, GIT_HISTORY_MAX_SUBJECT_LENGTH),
          author: truncate(commit.author, MAX_AUTHOR_LENGTH),
          authoredAt: commit.authoredAt,
        })),
        hasMore: true,
      };
    }

    consume(decoder.decode());
    if (malformed) {
      return yield* new GitHistoryError({
        reason: "git_failed",
        cause: new Error("Could not parse git history."),
      });
    }
    if (outcome.output.exitCode !== 0) {
      return yield* new GitHistoryError({
        reason: "git_failed",
        cause: new Error("Git history search failed."),
      });
    }
    if (pending.length > 0 || fields.length > 0) {
      return yield* new GitHistoryError({
        reason: "git_failed",
        cause: new Error("Could not parse git history."),
      });
    }
    return {
      commits: page.map((commit) => ({
        sha: commit.sha,
        subject: truncate(commit.subject, GIT_HISTORY_MAX_SUBJECT_LENGTH),
        author: truncate(commit.author, MAX_AUTHOR_LENGTH),
        authoredAt: commit.authoredAt,
      })),
      hasMore: matched > offset + GIT_HISTORY_PAGE_SIZE,
    };
  });

  const listRemoteNames = Effect.fn("GitHistoryService.listRemoteNames")(function* (cwd: string) {
    const result = yield* runGit("GitHistoryService.listRemoteNames", cwd, ["remote"], {
      allowNonZeroExit: true,
      maxOutputBytes: MAX_REMOTE_NAMES_BYTES,
    });
    if (result.exitCode !== 0) return [] as ReadonlyArray<string>;
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  });

  // A full `refs/heads/...` or `refs/remotes/...` selection is exact. A bare `remote/branch`
  // selection prefers that remote when the repository names it, so a local branch literally named
  // `origin/release` cannot shadow the remote-tracking branch the picker offered.
  const resolveRevision = Effect.fn("GitHistoryService.resolveRevision")(function* (
    cwd: string,
    branch: string | undefined,
  ) {
    if (branch === undefined || branch.trim() === "") return null;
    const selection = normalizeBranch(branch);
    if (selection === null) return yield* new GitHistoryError({ reason: "invalid_branch" });
    if (selection.ref === "HEAD") return null;

    const remoteNames =
      selection.kind === "auto" ? yield* listRemoteNames(cwd) : ([] as ReadonlyArray<string>);
    const matchingRemote = remoteNames
      .toSorted((left, right) => right.length - left.length)
      .find((name) => selection.ref.startsWith(`${name}/`));
    const candidates =
      selection.kind === "heads"
        ? [`refs/heads/${selection.ref}`]
        : selection.kind === "remotes"
          ? [`refs/remotes/${selection.ref}`]
          : matchingRemote !== undefined
            ? [`refs/remotes/${selection.ref}`, `refs/heads/${selection.ref}`]
            : [
                `refs/heads/${selection.ref}`,
                `refs/remotes/${selection.ref}`,
                `refs/remotes/origin/${selection.ref}`,
              ];

    for (const candidate of new Set(candidates)) {
      const result = yield* runGit(
        "GitHistoryService.resolveRevision",
        cwd,
        ["rev-parse", "--verify", "--quiet", "--end-of-options", `${candidate}^{commit}`],
        { allowNonZeroExit: true },
      );
      if (result.exitCode !== 0) continue;
      const sha = result.stdout.trim();
      if (FULL_SHA_PATTERN.test(sha)) return sha.toLowerCase();
    }
    return yield* new GitHistoryError({ reason: "branch_not_found" });
  });

  const resolveHead = Effect.fn("GitHistoryService.resolveHead")(function* (cwd: string) {
    const result = yield* runGit(
      "GitHistoryService.resolveHead",
      cwd,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      if (result.exitCode === 1 && result.stderr.trim() === "") return null;
      return yield* new GitHistoryError({
        reason: "git_failed",
        cause: new Error("Could not resolve HEAD."),
      });
    }
    const sha = result.stdout.trim();
    if (!FULL_SHA_PATTERN.test(sha)) {
      return yield* new GitHistoryError({
        reason: "git_failed",
        cause: new Error("Could not parse HEAD."),
      });
    }
    return sha.toLowerCase();
  });

  const resolveSnapshot = Effect.fn("GitHistoryService.resolveSnapshot")(function* (
    cwd: string,
    headSha: string,
  ) {
    if (!FULL_SHA_PATTERN.test(headSha)) {
      return yield* new GitHistoryError({ reason: "snapshot_not_found" });
    }
    const result = yield* runGit(
      "GitHistoryService.resolveSnapshot",
      cwd,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${headSha}^{commit}`],
      { allowNonZeroExit: true },
    );
    const sha = result.stdout.trim();
    if (result.exitCode !== 0 || !FULL_SHA_PATTERN.test(sha)) {
      return yield* new GitHistoryError({ reason: "snapshot_not_found" });
    }
    return sha.toLowerCase();
  });

  const read: GitHistoryService["Service"]["read"] = Effect.fn("GitHistoryService.read")(
    function* (input, options) {
      yield* takeRateLimit(options?.callerId);
      yield* assertWorkspaceBoundCwd(input.cwd);

      const handle = yield* vcsRegistry.detect({ cwd: input.cwd, requestedKind: "auto" }).pipe(
        Effect.mapError(
          (cause) =>
            new GitHistoryError({
              reason: "git_failed",
              cause,
            }),
        ),
      );
      if (handle === null) return yield* new GitHistoryError({ reason: "not_a_repository" });
      if (handle.kind !== "git") return yield* new GitHistoryError({ reason: "unsupported_vcs" });

      let headSha: string;
      if (input.headSha !== undefined) {
        // A page snapshot wins even when the branch moved or was deleted after page one.
        headSha = yield* resolveSnapshot(input.cwd, input.headSha);
      } else {
        const branchTip = yield* resolveRevision(input.cwd, input.branch);
        if (branchTip !== null) {
          headSha = branchTip;
        } else {
          const head = yield* resolveHead(input.cwd);
          if (head === null) return { commits: [], hasMore: false, headSha: null };
          headSha = head;
        }
      }

      const search = input.search?.trim() ?? "";
      const offset = input.offset ?? 0;
      if (search === "") {
        // One extra row is the hasMore probe; the list never counts the full history.
        const result = yield* runGit(
          "GitHistoryService.readPage",
          input.cwd,
          [
            ...GIT_LOG_ARGS,
            `--skip=${offset}`,
            `--max-count=${GIT_HISTORY_PAGE_SIZE + 1}`,
            headSha,
            "--",
          ],
          {
            maxOutputBytes: MAX_PAGE_OUTPUT_BYTES,
            timeoutMs: PAGE_TIMEOUT_MS,
          },
        );
        if (result.stdoutTruncated) {
          return yield* new GitHistoryError({ reason: "history_too_large" });
        }
        const commits = parseLog(result.stdout, false);
        if (commits === null) {
          return yield* new GitHistoryError({
            reason: "git_failed",
            cause: new Error("Could not parse git history."),
          });
        }
        return {
          commits: commits.slice(0, GIT_HISTORY_PAGE_SIZE).map((commit) => ({
            sha: commit.sha,
            subject: truncate(commit.subject, GIT_HISTORY_MAX_SUBJECT_LENGTH),
            author: truncate(commit.author, MAX_AUTHOR_LENGTH),
            authoredAt: commit.authoredAt,
          })),
          hasMore: commits.length > GIT_HISTORY_PAGE_SIZE,
          headSha,
        };
      }

      const result = yield* searchSlots.withPermits(1)(
        searchPage(input.cwd, headSha, offset, search.toLowerCase()),
      );
      return { ...result, headSha };
    },
  );

  return GitHistoryService.of({ read });
});

export const layer = Layer.effect(GitHistoryService, make);
