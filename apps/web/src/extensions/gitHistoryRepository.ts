import {
  threadChangedRepositories,
  threadGitRepositories,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useComposerDraftStore } from "~/composerDraftStore";
import { selectThreadGitRepositoryPath, useDiffPanelStore } from "~/diffPanelStore";
import { useProject, useQuietThreadProjection, useThreadWorkspace } from "~/state/entities";
import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";

interface QueryPresence {
  readonly isPending: boolean;
  readonly hasData: boolean;
}

/** Loading only while a needed answer is missing; a refresh of data we already have must not unmount. */
export function shouldWaitForGitHistoryRepository(input: {
  readonly selectedRepository: boolean;
  readonly threadCwd: string | null;
  readonly threadFolderIsRepo: boolean;
  readonly tracksFolders: boolean;
  readonly folderStatus: QueryPresence;
  readonly taskFolder: QueryPresence;
  readonly projectFolders: QueryPresence;
}): boolean {
  if (input.selectedRepository) return false;
  if (input.threadCwd !== null && input.folderStatus.isPending && !input.folderStatus.hasData) {
    return true;
  }
  if (input.tracksFolders && !input.threadFolderIsRepo) {
    return (
      (input.taskFolder.isPending && !input.taskFolder.hasData) ||
      (input.projectFolders.isPending && !input.projectFolders.hasData)
    );
  }
  return false;
}

/**
 * Resolves the History tab's repository the same way the Diff panel does: the persisted repo
 * selection, the thread or draft workspace, and the tracked-folder listing. No second copy.
 */
export function useGitHistoryRepository(environmentId: EnvironmentId, threadRef: ScopedThreadRef) {
  const workspace = useThreadWorkspace(threadRef);
  const draft = useComposerDraftStore((store) => store.getDraftSessionByRef(threadRef));
  const projectId = workspace?.projectId ?? draft?.projectId ?? null;
  const project = useProject(projectId === null ? null : { environmentId, projectId });
  const worktreePath = workspace?.worktreePath ?? draft?.worktreePath ?? null;
  const threadCwd = worktreePath ?? project?.workspaceRoot ?? null;
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;

  const taskFolderQuery = useEnvironmentQuery(
    tracksFolders && worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId,
          input: { worktreePath },
        })
      : null,
  );
  const projectFoldersQuery = useEnvironmentQuery(
    tracksFolders && worktreePath === null && projectId !== null
      ? filesystemEnvironment.listFolders({
          environmentId,
          input: { projectId },
        })
      : null,
  );
  const projection = useQuietThreadProjection(threadRef);
  const selectedRepositoryPath = useDiffPanelStore((state) =>
    selectThreadGitRepositoryPath(state, threadRef),
  );
  const repositories = threadGitRepositories({
    changed: projection === null ? [] : threadChangedRepositories(projection.projection),
    taskFolder: taskFolderQuery.data?.taskFolder ?? null,
    folders: projectFoldersQuery.data?.folders ?? null,
    threadCwd,
  });

  const folderStatus = useEnvironmentQuery(
    threadCwd === null ? null : vcsEnvironment.status({ environmentId, input: { cwd: threadCwd } }),
  );
  const threadFolderIsRepo = folderStatus.data?.isRepo ?? true;
  const selectedRepository =
    repositories.find((repository) => repository.repositoryPath === selectedRepositoryPath) ??
    (threadFolderIsRepo ? null : (repositories[0] ?? null));
  const cwd = selectedRepository?.cwd ?? threadCwd;
  const branchStatus = useEnvironmentQuery(
    cwd === null || cwd === threadCwd
      ? null
      : vcsEnvironment.status({ environmentId, input: { cwd } }),
  );
  const loading = shouldWaitForGitHistoryRepository({
    selectedRepository: selectedRepository !== null,
    threadCwd,
    threadFolderIsRepo,
    tracksFolders,
    folderStatus: { isPending: folderStatus.isPending, hasData: folderStatus.data !== null },
    taskFolder: { isPending: taskFolderQuery.isPending, hasData: taskFolderQuery.data !== null },
    projectFolders: {
      isPending: projectFoldersQuery.isPending,
      hasData: projectFoldersQuery.data !== null,
    },
  });

  return {
    cwd,
    repositoryName: selectedRepository?.name ?? project?.title ?? "",
    currentBranch:
      (cwd === threadCwd ? folderStatus.data?.refName : branchStatus.data?.refName) ??
      draft?.branch ??
      null,
    isGitRepo: threadFolderIsRepo || selectedRepository !== null,
    loading,
  };
}
