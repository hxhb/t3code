import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Option } from "effect";
import { HistoryIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { usePrimaryEnvironment } from "~/state/environments";
import { usePreparedConnection } from "~/state/session";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  useGitHistoryConfig,
  windowsForkDesktopGitHistoryActive,
  type GitHistoryConnection,
} from "./gitHistory";
import { hubExtensionsActiveHere, probeHubProxyEnabledWithRetry } from "./hubProfileSync";

export interface GitHistoryAvailability {
  readonly active: boolean;
  readonly connection: GitHistoryConnection | null;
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

/** Hub pages and a Windows Fork desktop may read history; the Labs switch still turns it off. */
function useGitHistoryAvailability(environmentId: EnvironmentId | null): GitHistoryAvailability {
  const config = useGitHistoryConfig();
  const prepared = usePreparedConnection(environmentId);
  const hubPage = useHubProxyHistoryAvailable();
  const windowsFork = windowsForkDesktopGitHistoryActive();
  if (
    !config.enabled ||
    environmentId === null ||
    !(hubPage || windowsFork) ||
    Option.isNone(prepared)
  ) {
    return { active: false, connection: null };
  }
  return { active: true, connection: prepared.value };
}

/** The native Diff panel's history button; opens or focuses the right panel's History tab. */
export function GitHistoryEntry(props: {
  threadRef: ScopedThreadRef | null;
  environmentId: EnvironmentId | null;
  cwd: string | null;
  enabled: boolean;
}) {
  const gt = useGT();
  const availability = useGitHistoryAvailability(props.environmentId);
  const threadRef = props.threadRef;
  if (
    !props.enabled ||
    !availability.active ||
    threadRef === null ||
    props.environmentId === null ||
    props.cwd === null
  ) {
    return null;
  }

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`History`}
          onClick={() => useRightPanelStore.getState().open(threadRef, "git-history")}
        />
      }
      label={gt`History`}
    >
      <HistoryIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

export function useGitHistoryMenuAction(
  threadRef: ScopedThreadRef | null,
  projectAvailable: boolean,
):
  | { readonly label: string; readonly onClick: () => void; readonly available: boolean }
  | undefined {
  const gt = useGT();
  const availability = useGitHistoryAvailability(threadRef?.environmentId ?? null);
  if (threadRef === null || !availability.active) return undefined;
  return {
    label: gt`History`,
    available: projectAvailable,
    onClick: () => useRightPanelStore.getState().open(threadRef, "git-history"),
  };
}
