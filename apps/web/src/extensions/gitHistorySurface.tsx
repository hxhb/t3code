import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Option } from "effect";
import { HistoryIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { usePrimaryEnvironment } from "~/state/environments";
import { usePreparedConnection } from "~/state/session";
import { useRightPanelStore } from "~/rightPanelStore";
import { useGitHistoryConfig, windowsForkDesktopGitHistoryActive } from "./gitHistory";
import { hubExtensionsActiveHere, probeHubProxyEnabledWithRetry } from "./hubProfileSync";

export interface GitHistoryAction {
  readonly label: string;
  readonly available: boolean;
  readonly onClick: () => void;
}

/** A plain Fork web page can advertise peerLinks too; only an enabled Hub proxy counts. */
function hubProxyHistoryAvailable(input: {
  readonly hubCandidate: boolean;
  readonly proxyEnabled: boolean;
}): boolean {
  return input.hubCandidate && input.proxyEnabled;
}

export function useHubProxyHistoryAvailable(): boolean {
  const primary = usePrimaryEnvironment();
  const hubCandidate = hubExtensionsActiveHere() && offersLinkedEnvironments(primary?.serverConfig);
  const [proxyEnabled, setProxyEnabled] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the Hub proxy probe knows whether this page may show Fork history
  useEffect(() => {
    if (!hubCandidate) return;
    let cancelled = false;
    void probeHubProxyEnabledWithRetry().then((enabled) => {
      if (!cancelled) setProxyEnabled(enabled);
    });
    return () => {
      cancelled = true;
    };
  }, [hubCandidate]);

  return hubProxyHistoryAvailable({ hubCandidate, proxyEnabled });
}

export function GitHistoryToolbarButton({ action }: { action: GitHistoryAction | undefined }) {
  const gt = useGT();
  if (!action?.available) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          className="shrink-0 [-webkit-app-region:no-drag]"
          aria-label={gt`Open repository history`}
          onClick={action.onClick}
        />
      }
      label={action.label}
      side="bottom"
    >
      <HistoryIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

export function useGitHistoryMenuAction(
  threadRef: ScopedThreadRef | null,
  projectAvailable: boolean,
): GitHistoryAction | undefined {
  const gt = useGT();
  const config = useGitHistoryConfig();
  const prepared = usePreparedConnection(threadRef?.environmentId ?? null);
  const hubPage = useHubProxyHistoryAvailable();
  if (
    threadRef === null ||
    !config.enabled ||
    !(hubPage || windowsForkDesktopGitHistoryActive()) ||
    Option.isNone(prepared)
  ) {
    return undefined;
  }
  return {
    label: gt`History`,
    available: projectAvailable,
    onClick: () => useRightPanelStore.getState().open(threadRef, "git-history"),
  };
}
