import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { useEffect } from "react";

import { useFilesystemReadAccess } from "~/state/filesystem";
import { usePreparedConnection } from "~/state/session";
import { useRightPanelStore } from "~/rightPanelStore";
import { GitHistoryPanel } from "./GitHistoryEntry";
import { useGitHistoryConfig } from "./gitHistory";
import { useGitHistoryRepository } from "./gitHistoryRepository";

/** The native right-panel History tab: resolves its repository, then mounts the shared panel. */
export function GitHistoryPanelHost(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
}) {
  const config = useGitHistoryConfig();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- turns off the already-open tab when Labs disables History
  useEffect(() => {
    if (config.enabled) return;
    useRightPanelStore.getState().closeSurface(props.threadRef, "git-history");
  }, [config.enabled, props.threadRef]);
  if (!config.enabled) return null;
  return <EnabledGitHistoryPanelHost {...props} />;
}

function EnabledGitHistoryPanelHost(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const repository = useGitHistoryRepository(props.environmentId, props.threadRef);
  const prepared = usePreparedConnection(props.environmentId);
  const fileAccess = useFilesystemReadAccess(props.environmentId);

  if (prepared._tag === "None") {
    return <HistoryMessage>{gt`The environment is not connected.`}</HistoryMessage>;
  }
  if (fileAccess.isPending) {
    return <HistoryMessage>{gt`Loading history`}</HistoryMessage>;
  }
  if (repository.loading) {
    return <HistoryMessage>{gt`Loading history`}</HistoryMessage>;
  }
  if (!fileAccess.canReadFiles) {
    return (
      <HistoryMessage>
        {fileAccess.error ?? gt`Your session cannot read this repository's history.`}
      </HistoryMessage>
    );
  }
  if (repository.cwd === null || !repository.isGitRepo) {
    return <HistoryMessage>{gt`This folder is not a Git repository.`}</HistoryMessage>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <GitHistoryPanel
        key={`${props.threadRef.environmentId}:${props.threadRef.threadId}:${repository.cwd}`}
        environmentId={props.environmentId}
        connection={prepared.value}
        cwd={repository.cwd}
        repositoryName={repository.repositoryName || undefined}
        currentBranch={repository.currentBranch}
      />
    </div>
  );
}

function HistoryMessage({ children }: { children: string }) {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center text-xs text-muted-foreground">
      {children}
    </div>
  );
}
