import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { VcsProcessMissingExitCodeError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import * as GitHistoryService from "./GitHistoryService.ts";

const layerKnownWorkspaces = (contains: (realPath: string) => boolean) =>
  Layer.succeed(
    KnownWorkspaces.KnownWorkspaces,
    KnownWorkspaces.KnownWorkspaces.of({
      contains: (realPath) => Effect.succeed(contains(realPath)),
      assertContains: () => Effect.void,
    }),
  );

interface RecordedGitCall {
  readonly operation: string;
  readonly args: ReadonlyArray<string>;
}

interface GitHistoryLayerOptions {
  readonly executeCalls?: Array<RecordedGitCall>;
  readonly homeDirectory?: string;
  readonly contains?: (realPath: string) => boolean;
  readonly wrapVcsProcess?: (
    process: VcsProcess.VcsProcess["Service"],
  ) => VcsProcess.VcsProcess["Service"];
}

const layerGitHistory = (
  workspaceRoot: string,
  baseDir: string,
  options: GitHistoryLayerOptions = {},
) => {
  const executeCalls = options.executeCalls;
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const serverConfig = ServerConfig.layerTest(workspaceRoot, baseDir);
  const realGitDriver = GitVcsDriver.layer.pipe(
    Layer.provide(serverConfig),
    Layer.provide(layerNode),
  );
  const gitDriver =
    executeCalls === undefined
      ? realGitDriver
      : Layer.effect(
          GitVcsDriver.GitVcsDriver,
          Effect.gen(function* () {
            const driver = yield* GitVcsDriver.GitVcsDriver;
            return GitVcsDriver.GitVcsDriver.of({
              ...driver,
              execute: (input) => {
                executeCalls.push({ operation: input.operation, args: input.args });
                return driver.execute(input);
              },
            });
          }),
        ).pipe(Layer.provide(realGitDriver));
  const wrapVcsProcess = options.wrapVcsProcess;
  const vcsProcess =
    wrapVcsProcess === undefined
      ? VcsProcess.layer
      : Layer.effect(
          VcsProcess.VcsProcess,
          Effect.gen(function* () {
            const inner = yield* VcsProcess.VcsProcess;
            return VcsProcess.VcsProcess.of(wrapVcsProcess(inner));
          }),
        ).pipe(Layer.provide(VcsProcess.layer));
  const vcsRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(vcsProcess),
    Layer.provide(serverConfig),
    Layer.provideMerge(gitDriver),
    Layer.provide(layerNode),
  );
  const homeLayer =
    options.homeDirectory === undefined
      ? Layer.empty
      : Layer.succeed(HostProcess.HomeDirectory, options.homeDirectory);
  return GitHistoryService.layer.pipe(
    Layer.provide(layerKnownWorkspaces(options.contains ?? (() => false))),
    Layer.provideMerge(gitDriver),
    Layer.provideMerge(vcsRegistry),
    Layer.provide(vcsProcess),
    Layer.provide(serverConfig),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(homeLayer),
  );
};

const git = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    return yield* driver.execute({
      operation: "GitHistoryService.test.git",
      cwd,
      args,
      ...(env === undefined ? {} : { env }),
    });
  });

const fastImport = (cwd: string, count: number, needleAt: number) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    let script = "";
    for (let index = 0; index < count; index += 1) {
      const message = index === needleAt ? `commit ${index} rare-needle\n` : `commit ${index}\n`;
      script += "commit refs/heads/main\n";
      script += `mark :${index + 1}\n`;
      script += "committer T <t@example.test> 1700000000 +0000\n";
      script += `data ${message.length}\n${message}`;
      if (index > 0) script += `from :${index}\n`;
      script += "\n";
    }
    return yield* driver.execute({
      operation: "GitHistoryService.test.fastImport",
      cwd,
      args: ["fast-import", "--quiet"],
      stdin: script,
    });
  });

const commit = (cwd: string, message: string, author: string, authoredAt: string) =>
  git(cwd, ["commit", "--allow-empty", "-m", message], {
    ...process.env,
    GIT_AUTHOR_NAME: author,
    GIT_AUTHOR_EMAIL: `${author.toLowerCase()}@example.test`,
    GIT_AUTHOR_DATE: authoredAt,
    GIT_COMMITTER_NAME: author,
    GIT_COMMITTER_EMAIL: `${author.toLowerCase()}@example.test`,
    GIT_COMMITTER_DATE: authoredAt,
  });

const read = (input: GitHistoryService.GitHistoryRequest, callerId = "test-session") =>
  Effect.gen(function* () {
    const history = yield* GitHistoryService.GitHistoryService;
    return yield* history.read(input, { callerId });
  });

describe("GitHistoryService", () => {
  it.effect("pages newest-first commit history in bounded pages", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });
      const executeCalls: Array<RecordedGitCall> = [];

      yield* Effect.gen(function* () {
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        for (let index = 0; index < 52; index += 1) {
          yield* commit(
            workspaceRoot,
            `Commit ${String(index).padStart(2, "0")}`,
            "Pager",
            `2024-01-${String((index % 28) + 1).padStart(2, "0")}T12:00:00+00:00`,
          );
        }

        executeCalls.length = 0;
        const first = yield* read({ cwd: workspaceRoot });
        assert.strictEqual(first.commits.length, 50);
        assert.strictEqual(first.hasMore, true);
        assert.strictEqual(first.commits[0]?.subject, "Commit 51");
        assert.strictEqual(first.commits[49]?.subject, "Commit 02");
        const firstPageCalls = executeCalls.filter(
          (call) => call.operation === "GitHistoryService.readPage",
        );
        assert.strictEqual(firstPageCalls.length, 1);
        assert.deepStrictEqual(
          firstPageCalls[0]?.args.filter((arg) => arg.startsWith("--max-count=")),
          ["--max-count=51"],
        );
        assert.ok(firstPageCalls[0]?.args.includes("--skip=0"));
        assert.ok(
          !executeCalls.some((call) =>
            call.args.some((arg) => arg.includes("rev-list") || arg.includes("--count")),
          ),
        );

        const firstSearch = yield* read({ cwd: workspaceRoot, search: "commit" });
        assert.strictEqual(firstSearch.commits.length, 50);
        assert.strictEqual(firstSearch.hasMore, true);

        executeCalls.length = 0;
        const second = yield* read({ cwd: workspaceRoot, offset: 50 });
        assert.deepStrictEqual(
          second.commits.map((entry) => entry.subject),
          ["Commit 01", "Commit 00"],
        );
        assert.strictEqual(second.hasMore, false);
        const secondPageCalls = executeCalls.filter(
          (call) => call.operation === "GitHistoryService.readPage",
        );
        assert.strictEqual(secondPageCalls.length, 1);
        assert.ok(secondPageCalls[0]?.args.includes("--skip=50"));
        assert.deepStrictEqual(
          secondPageCalls[0]?.args.filter((arg) => arg.startsWith("--max-count=")),
          ["--max-count=51"],
        );

        const secondSearch = yield* read({ cwd: workspaceRoot, search: "commit", offset: 50 });
        assert.deepStrictEqual(
          secondSearch.commits.map((entry) => entry.subject),
          ["Commit 01", "Commit 00"],
        );
        assert.strictEqual(secondSearch.hasMore, false);
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir, { executeCalls })));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("searches subject, author, and SHA across the full history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.gen(function* () {
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        yield* commit(workspaceRoot, "Initial setup", "Builder", "2024-02-01T10:00:00+00:00");
        yield* commit(
          workspaceRoot,
          "Fix the lighthouse",
          "Navigator",
          "2024-02-02T10:00:00+00:00",
        );
        yield* commit(workspaceRoot, "Update docs", "Writer", "2024-02-03T10:00:00+00:00");
        const all = yield* read({ cwd: workspaceRoot });
        const lighthouse = all.commits.find((entry) => entry.subject === "Fix the lighthouse");
        assert.ok(lighthouse);

        const bySubject = yield* read({ cwd: workspaceRoot, search: "LIGHTHOUSE" });
        assert.deepStrictEqual(
          bySubject.commits.map((entry) => entry.subject),
          ["Fix the lighthouse"],
        );

        const byAuthor = yield* read({ cwd: workspaceRoot, search: "navigator" });
        assert.deepStrictEqual(
          byAuthor.commits.map((entry) => entry.subject),
          ["Fix the lighthouse"],
        );

        const bySha = yield* read({ cwd: workspaceRoot, search: lighthouse.sha.slice(0, 8) });
        assert.deepStrictEqual(
          bySha.commits.map((entry) => entry.sha),
          [lighthouse.sha],
        );
        assert.strictEqual(bySha.commits[0]?.authoredAt, "2024-02-02T10:00:00Z");
        assert.strictEqual(bySha.commits[0]?.author, "Navigator");
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads local and remote-tracking branches without checking out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        yield* commit(workspaceRoot, "One", "Main", "2024-03-01T10:00:00+00:00");
        yield* commit(workspaceRoot, "Two", "Main", "2024-03-02T10:00:00+00:00");
        const featureTip = (yield* driver.execute({
          operation: "GitHistoryService.test.featureTip",
          cwd: workspaceRoot,
          args: ["rev-parse", "HEAD"],
        })).stdout.trim();
        yield* git(workspaceRoot, ["branch", "feature", featureTip]);
        yield* git(workspaceRoot, ["update-ref", "refs/remotes/origin/release", featureTip]);
        yield* commit(workspaceRoot, "Three", "Main", "2024-03-03T10:00:00+00:00");

        const before = yield* driver.readCurrentBranch(workspaceRoot);
        const local = yield* read({ cwd: workspaceRoot, branch: "feature" });
        assert.deepStrictEqual(
          local.commits.map((entry) => entry.subject),
          ["Two", "One"],
        );
        const remoteByName = yield* read({ cwd: workspaceRoot, branch: "origin/release" });
        assert.deepStrictEqual(
          remoteByName.commits.map((entry) => entry.subject),
          ["Two", "One"],
        );
        const remoteByShortName = yield* read({ cwd: workspaceRoot, branch: "release" });
        assert.deepStrictEqual(
          remoteByShortName.commits.map((entry) => entry.subject),
          ["Two", "One"],
        );
        const current = yield* read({ cwd: workspaceRoot });
        assert.deepStrictEqual(
          current.commits.map((entry) => entry.subject),
          ["Three", "Two", "One"],
        );
        assert.strictEqual(yield* driver.readCurrentBranch(workspaceRoot), before);
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns an empty page for an empty repository", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.gen(function* () {
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        const result = yield* read({ cwd: workspaceRoot });
        assert.deepStrictEqual(result, { commits: [], hasMore: false, headSha: null });
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects paths outside the workspace, invalid branches, and non-repositories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-outside-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });
      const repository = `${workspaceRoot}/repository`;
      const plain = `${workspaceRoot}/plain`;
      yield* fs.makeDirectory(repository);
      yield* fs.makeDirectory(plain);

      yield* Effect.gen(function* () {
        yield* git(repository, ["init", "-b", "main"]);
        yield* commit(repository, "One", "Main", "2024-04-01T10:00:00+00:00");

        const outsideError = yield* read({ cwd: outside }).pipe(Effect.flip);
        assert.strictEqual(outsideError.reason, "workspace_not_allowed");

        const invalidBranch = yield* read({ cwd: repository, branch: "-main" }).pipe(Effect.flip);
        assert.strictEqual(invalidBranch.reason, "invalid_branch");

        const missingBranch = yield* read({ cwd: repository, branch: "missing" }).pipe(Effect.flip);
        assert.strictEqual(missingBranch.reason, "branch_not_found");

        const notRepository = yield* read({ cwd: plain }).pipe(Effect.flip);
        assert.strictEqual(notRepository.reason, "not_a_repository");
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rate limits one session without throttling another", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.gen(function* () {
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        for (let index = 0; index < 30; index += 1) {
          yield* read({ cwd: workspaceRoot }, "limited-session");
        }
        const limited = yield* read({ cwd: workspaceRoot }, "limited-session").pipe(Effect.flip);
        assert.strictEqual(limited.reason, "rate_limited");
        assert.strictEqual(limited.retryAfterSeconds, 1);

        const other = yield* read({ cwd: workspaceRoot }, "other-session");
        assert.deepStrictEqual(other, { commits: [], hasMore: false, headSha: null });
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("pins later pages to the first response's headSha", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.gen(function* () {
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        for (let index = 1; index <= 55; index += 1) {
          yield* commit(
            workspaceRoot,
            `old-${String(index).padStart(2, "0")}`,
            "Pager",
            "2024-05-01T10:00:00+00:00",
          );
        }

        const first = yield* read({ cwd: workspaceRoot });
        const pinned = first.headSha;
        assert.ok(pinned);
        assert.strictEqual(first.commits.length, 50);
        assert.strictEqual(first.hasMore, true);

        for (let index = 1; index <= 50; index += 1) {
          yield* commit(
            workspaceRoot,
            `new-${String(index).padStart(2, "0")}`,
            "Pager",
            "2024-06-01T10:00:00+00:00",
          );
        }

        const second = yield* read({ cwd: workspaceRoot, headSha: pinned, offset: 50 });
        assert.strictEqual(second.headSha, pinned);
        assert.deepStrictEqual(
          second.commits.map((entry) => entry.subject),
          ["old-05", "old-04", "old-03", "old-02", "old-01"],
        );
        assert.strictEqual(second.hasMore, false);

        const fresh = yield* read({ cwd: workspaceRoot });
        assert.notStrictEqual(fresh.headSha, pinned);
        assert.strictEqual(fresh.commits[0]?.subject, "new-50");
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("distinguishes a deleted branch from a deleted page snapshot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.gen(function* () {
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        yield* commit(workspaceRoot, "One", "Main", "2024-07-01T10:00:00+00:00");
        yield* git(workspaceRoot, ["branch", "feature"]);

        const feature = yield* read({ cwd: workspaceRoot, branch: "feature" });
        assert.strictEqual(feature.commits[0]?.subject, "One");
        assert.ok(feature.headSha);

        yield* git(workspaceRoot, ["branch", "-D", "feature"]);
        const deletedBranch = yield* read({ cwd: workspaceRoot, branch: "feature" }).pipe(
          Effect.flip,
        );
        assert.strictEqual(deletedBranch.reason, "branch_not_found");

        const deletedSnapshot = yield* read({
          cwd: workspaceRoot,
          headSha: "0".repeat(40),
        }).pipe(Effect.flip);
        assert.strictEqual(deletedSnapshot.reason, "snapshot_not_found");
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves exact full refs and prefers a named remote for remote/branch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.gen(function* () {
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        yield* commit(workspaceRoot, "local", "Local", "2024-08-01T10:00:00+00:00");
        const localSha = (yield* git(workspaceRoot, ["rev-parse", "HEAD"])).stdout.trim();
        yield* commit(workspaceRoot, "remote", "Remote", "2024-08-02T10:00:00+00:00");
        const remoteSha = (yield* git(workspaceRoot, ["rev-parse", "HEAD"])).stdout.trim();
        yield* git(workspaceRoot, ["remote", "add", "origin", workspaceRoot]);
        yield* git(workspaceRoot, ["branch", "origin/release", localSha]);
        yield* git(workspaceRoot, ["update-ref", "refs/remotes/origin/release", remoteSha]);

        const byRemoteName = yield* read({ cwd: workspaceRoot, branch: "origin/release" });
        assert.strictEqual(byRemoteName.commits[0]?.subject, "remote");
        assert.strictEqual(byRemoteName.headSha, remoteSha);

        const byLocalFullRef = yield* read({
          cwd: workspaceRoot,
          branch: "refs/heads/origin/release",
        });
        assert.strictEqual(byLocalFullRef.commits[0]?.subject, "local");
        assert.strictEqual(byLocalFullRef.headSha, localSha);

        const byRemoteFullRef = yield* read({
          cwd: workspaceRoot,
          branch: "refs/remotes/origin/release",
        });
        assert.strictEqual(byRemoteFullRef.commits[0]?.subject, "remote");
        assert.strictEqual(byRemoteFullRef.headSha, remoteSha);
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("searches sparse and missing terms past the old 4 MiB scan cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.gen(function* () {
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        yield* fastImport(workspaceRoot, 60_000, 10);

        const sparse = yield* read({ cwd: workspaceRoot, search: "rare-needle" });
        assert.strictEqual(sparse.commits.length, 1);
        assert.strictEqual(sparse.hasMore, false);
        assert.match(sparse.headSha ?? "", /^[0-9a-f]{40}$/u);

        const missing = yield* read({ cwd: workspaceRoot, search: "never-present-term" });
        assert.deepStrictEqual(missing.commits, []);
        assert.strictEqual(missing.hasMore, false);
        assert.strictEqual(missing.headSha, sparse.headSha);
      }).pipe(Effect.provide(layerGitHistory(workspaceRoot, baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns a search failure promptly instead of waiting on the stop signal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            layerGitHistory(workspaceRoot, baseDir, {
              wrapVcsProcess: (inner) =>
                VcsProcess.VcsProcess.of({
                  run: (input) =>
                    input.operation === "GitHistoryService.search"
                      ? Effect.fail(
                          new VcsProcessMissingExitCodeError({
                            operation: input.operation,
                            command: input.command,
                            cwd: input.cwd,
                            argumentCount: input.args.length,
                          }),
                        )
                      : inner.run(input),
                }),
            }),
          );
          yield* git(workspaceRoot, ["init", "-b", "main"]).pipe(Effect.provideContext(context));
          yield* commit(workspaceRoot, "One", "Main", "2024-09-01T10:00:00+00:00").pipe(
            Effect.provideContext(context),
          );

          const failure = yield* read({ cwd: workspaceRoot, search: "anything" }).pipe(
            Effect.provideContext(context),
            Effect.flip,
            Effect.timeoutOption("2 seconds"),
          );
          if (Option.isNone(failure)) assert.fail("search failure timed out");
          assert.strictEqual(failure.value.reason, "git_failed");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("caps concurrent searches at two", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });
      const active = yield* Ref.make(0);
      const release = yield* Deferred.make<void>();
      const twoEntered = yield* Deferred.make<void>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            layerGitHistory(workspaceRoot, baseDir, {
              wrapVcsProcess: (inner) =>
                VcsProcess.VcsProcess.of({
                  run: (input) =>
                    input.operation !== "GitHistoryService.search"
                      ? inner.run(input)
                      : Ref.updateAndGet(active, (count) => count + 1).pipe(
                          Effect.tap((count) =>
                            count >= 2 ? Deferred.succeed(twoEntered, void 0) : Effect.void,
                          ),
                          Effect.andThen(Deferred.await(release)),
                          Effect.ensuring(Ref.update(active, (count) => count - 1)),
                          Effect.as({
                            exitCode: ChildProcessSpawner.ExitCode(0),
                            stdout: "",
                            stderr: "",
                            stdoutTruncated: false,
                            stderrTruncated: false,
                          }),
                        ),
                }),
            }),
          );
          yield* git(workspaceRoot, ["init", "-b", "main"]).pipe(Effect.provideContext(context));
          yield* commit(workspaceRoot, "One", "Main", "2024-10-01T10:00:00+00:00").pipe(
            Effect.provideContext(context),
          );

          const fiber = yield* Effect.forkChild(
            Effect.all(
              [
                read({ cwd: workspaceRoot, search: "one" }),
                read({ cwd: workspaceRoot, search: "two" }),
                read({ cwd: workspaceRoot, search: "three" }),
              ],
              { concurrency: "unbounded" },
            ).pipe(Effect.provideContext(context)),
          );

          yield* Deferred.await(twoEntered);
          assert.strictEqual(yield* Ref.get(active), 2);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(active), 2);

          yield* Deferred.succeed(release, void 0);
          const results = yield* Fiber.join(fiber);
          assert.strictEqual(results.length, 3);
          assert.strictEqual(yield* Ref.get(active), 0);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("releases the search slot when a request is interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });
      const blocked = yield* Ref.make(true);
      const entered = yield* Deferred.make<void>();
      const pending = yield* Deferred.make<void>();
      const cleaned = yield* Deferred.make<void>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            layerGitHistory(workspaceRoot, baseDir, {
              wrapVcsProcess: (inner) =>
                VcsProcess.VcsProcess.of({
                  run: (input) =>
                    input.operation !== "GitHistoryService.search"
                      ? inner.run(input)
                      : Ref.get(blocked).pipe(
                          Effect.flatMap((isBlocked) =>
                            isBlocked
                              ? Deferred.succeed(entered, void 0).pipe(
                                  Effect.andThen(Deferred.await(pending)),
                                  Effect.ensuring(Deferred.succeed(cleaned, void 0)),
                                  Effect.as({
                                    exitCode: ChildProcessSpawner.ExitCode(0),
                                    stdout: "",
                                    stderr: "",
                                    stdoutTruncated: false,
                                    stderrTruncated: false,
                                  }),
                                )
                              : Effect.succeed({
                                  exitCode: ChildProcessSpawner.ExitCode(0),
                                  stdout: "",
                                  stderr: "",
                                  stdoutTruncated: false,
                                  stderrTruncated: false,
                                }),
                          ),
                        ),
                }),
            }),
          );
          yield* git(workspaceRoot, ["init", "-b", "main"]).pipe(Effect.provideContext(context));
          yield* commit(workspaceRoot, "One", "Main", "2024-11-01T10:00:00+00:00").pipe(
            Effect.provideContext(context),
          );
          const readInLayer = (input: GitHistoryService.GitHistoryRequest) =>
            read(input).pipe(Effect.provideContext(context));

          const fiber = yield* Effect.forkChild(
            readInLayer({ cwd: workspaceRoot, search: "interrupt-me" }),
          );
          yield* Deferred.await(entered);
          const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.timeoutOption("2 seconds"));
          assert.isTrue(Option.isSome(interrupted));
          const cleanedUp = yield* Deferred.await(cleaned).pipe(Effect.timeoutOption("2 seconds"));
          assert.isTrue(Option.isSome(cleanedUp));

          yield* Ref.set(blocked, false);
          const after = yield* readInLayer({ cwd: workspaceRoot, search: "after-interrupt" });
          assert.deepStrictEqual(after.commits, []);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not treat home or a filesystem root as a workspace-wide grant", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-home-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-history-base-" });
      const repository = path.join(home, "repo");
      yield* fs.makeDirectory(repository);

      yield* Effect.gen(function* () {
        yield* git(repository, ["init", "-b", "main"]);
        yield* commit(repository, "One", "Main", "2024-12-01T10:00:00+00:00");
      }).pipe(Effect.provide(layerGitHistory(repository, baseDir)));

      const homeDenied = yield* read({ cwd: repository }).pipe(
        Effect.flip,
        Effect.provide(
          layerGitHistory(home, baseDir, {
            homeDirectory: home,
          }),
        ),
      );
      assert.strictEqual(homeDenied.reason, "workspace_not_allowed");

      const registered = yield* read({ cwd: repository }).pipe(
        Effect.provide(
          layerGitHistory(home, baseDir, {
            homeDirectory: home,
            contains: () => true,
          }),
        ),
      );
      assert.strictEqual(registered.commits[0]?.subject, "One");

      const root = path.parse(home).root;
      const rootDenied = yield* read({ cwd: repository }).pipe(
        Effect.flip,
        Effect.provide(
          layerGitHistory(root, baseDir, {
            homeDirectory: home,
          }),
        ),
      );
      assert.strictEqual(rootDenied.reason, "workspace_not_allowed");

      const project = path.join(home, "project");
      const projectRepository = path.join(project, "repo");
      yield* fs.makeDirectory(projectRepository, { recursive: true });
      yield* Effect.gen(function* () {
        yield* git(projectRepository, ["init", "-b", "main"]);
        yield* commit(projectRepository, "Two", "Main", "2024-12-02T10:00:00+00:00");
      }).pipe(Effect.provide(layerGitHistory(projectRepository, baseDir)));

      const launchSubdirectory = yield* read({ cwd: projectRepository }).pipe(
        Effect.provide(
          layerGitHistory(project, baseDir, {
            homeDirectory: home,
          }),
        ),
      );
      assert.strictEqual(launchSubdirectory.commits[0]?.subject, "Two");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
