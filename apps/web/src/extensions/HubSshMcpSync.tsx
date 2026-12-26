import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { requiredScopesForServerSettingsPatch } from "@t3tools/contracts/settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import {
  useEnvironments,
  usePrimaryEnvironment,
  type EnvironmentPresentation,
} from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import {
  claimSshMcpAttempt,
  fetchSshMcpProvision,
  sshExtensionsActiveHere,
  isLoopbackUrl,
  planSshMcpProvisionPatch,
  probeHubProxyEnabledWithRetry,
  readSshMcpSyncState,
  resolveEffectiveSshMcpEndpoint,
  sshMcpProvisionApplied,
  SSH_BROKER_CONFIG_UPDATED_EVENT,
  SSH_HOSTS_UPDATED_EVENT,
  writeSshMcpSyncBookmark,
  type SshMcpProvisionPlan,
  type SshMcpProvisionResponse,
} from "./hubProfileSync";

const QUIET = { reportFailure: false, reportDefect: false } as const;

/** The two plan outcomes that write settings. */
type SshMcpWritePlan = Extract<SshMcpProvisionPlan, { readonly action: "create" | "update" }>;

/**
 * Keeps a t3-ssh MCP server with the Hub's current token on every connected machine, including
 * machines linked before this component existed and machines another tab links later. It runs
 * apart from HubClientProfileSync, because that sync must never carry the token. Renders nothing.
 */
export function HubSshMcpSync() {
  const primary = usePrimaryEnvironment();
  const { environments, isReady } = useEnvironments();
  if (!sshExtensionsActiveHere() || !isReady || primary?.connection.phase !== "connected")
    return null;
  return (
    <ConnectedHubSync
      key={primary.environmentId}
      primaryEnvironmentId={primary.environmentId}
      environments={environments}
    />
  );
}

function ConnectedHubSync({
  primaryEnvironmentId,
  environments,
}: {
  primaryEnvironmentId: EnvironmentId;
  environments: readonly EnvironmentPresentation[];
}) {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, QUIET);
  const manageable = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const provisionRef = useRef<SshMcpProvisionResponse | null>(null);
  const [revision, setRevision] = useState(0);
  const inFlightRef = useRef(new Set<string>());
  const attemptsRef = useRef(new Map<string, string>());
  // The attempt key of the latest provision, so a token rotation mid-write gets a second try.
  const latestAttemptKeyRef = useRef("");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Hub answers this probe, so the page cannot know it earlier
  useEffect(() => {
    let cancelled = false;
    void probeHubProxyEnabledWithRetry().then((enabled) => {
      if (!cancelled) setProxyEnabled(enabled);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the token and its fingerprint come from the Hub, never from local state
  useEffect(() => {
    if (!proxyEnabled) return;
    let controller: AbortController | undefined;
    const load = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void fetchSshMcpProvision(signal)
        .then((response) => {
          if (signal.aborted) return;
          provisionRef.current = response.available && response.autoProvisionMcp ? response : null;
          setRevision((value) => value + 1);
        })
        .catch(() => {
          if (signal.aborted) return;
          console.warn("[hub-ssh-mcp-sync] provision failed");
          provisionRef.current = null;
          latestAttemptKeyRef.current = "";
        });
    };
    load();
    const onConfigUpdated = () => {
      // A new token or endpoint deserves a fresh attempt on every machine.
      attemptsRef.current.clear();
      latestAttemptKeyRef.current = "";
      provisionRef.current = null;
      load();
    };
    // The broker answers `no-hosts` until the user adds one; the first host changes that answer.
    const onHostsUpdated = () => load();
    window.addEventListener(SSH_BROKER_CONFIG_UPDATED_EVENT, onConfigUpdated);
    window.addEventListener(SSH_HOSTS_UPDATED_EVENT, onHostsUpdated);
    return () => {
      controller?.abort();
      provisionRef.current = null;
      latestAttemptKeyRef.current = "";
      attemptsRef.current.clear();
      window.removeEventListener(SSH_BROKER_CONFIG_UPDATED_EVENT, onConfigUpdated);
      window.removeEventListener(SSH_HOSTS_UPDATED_EVENT, onHostsUpdated);
    };
  }, [proxyEnabled]);

  /** One machine, written alone: a slow link never holds up the machines after it. */
  const syncOne = async (
    environmentId: EnvironmentId,
    plan: SshMcpWritePlan,
    targetUrl: string,
    tokenFingerprint: string,
    attemptKey: string,
  ): Promise<void> => {
    try {
      const result = await updateSettings({
        environmentId,
        input: { patch: plan.patch },
      });
      if (result._tag === "Success" && sshMcpProvisionApplied(result.value, plan)) {
        if (latestAttemptKeyRef.current === attemptKey) {
          writeSshMcpSyncBookmark(environmentId, { url: targetUrl, tokenFingerprint });
        }
      } else {
        console.warn("[hub-ssh-mcp-sync] settings update not applied", { environmentId });
      }
    } catch {
      console.warn("[hub-ssh-mcp-sync] settings update threw", { environmentId });
    }
    inFlightRef.current.delete(environmentId);
    // A rotated token arrived while this write was in flight; the reconcile that saw it skipped
    // this machine, so give the new attempt one turn.
    const latestAttemptKey = latestAttemptKeyRef.current;
    if (
      latestAttemptKey !== "" &&
      (latestAttemptKey !== attemptKey || !attemptsRef.current.has(environmentId))
    ) {
      setRevision((value) => value + 1);
    }
  };

  const reconcile = useEffectEvent(
    (
      current: SshMcpProvisionResponse | null,
      machines: ReadonlyArray<EnvironmentPresentation>,
      writableProviders: ReadonlySet<EnvironmentId>,
      hubEnvironmentId: EnvironmentId,
    ) => {
      if (current === null || !current.available || !current.autoProvisionMcp) {
        latestAttemptKeyRef.current = "";
        return;
      }
      const targetUrl = resolveEffectiveSshMcpEndpoint(current.mcpEndpoint);
      // A loopback endpoint answers only on the Hub machine; a remote machine would hold an MCP
      // server it can never reach, so only the Hub gets that address.
      const loopbackEndpoint = isLoopbackUrl(targetUrl);
      const attemptKey = JSON.stringify([
        hubEnvironmentId,
        current.serverName,
        targetUrl,
        current.tokenFingerprint,
      ]);
      latestAttemptKeyRef.current = attemptKey;
      const tokenFingerprint = current.tokenFingerprint;
      const syncState = readSshMcpSyncState();
      const connected = new Set<string>(
        machines
          .filter((machine) => machine.connection.phase === "connected")
          .map((machine) => machine.environmentId),
      );
      for (const id of attemptsRef.current.keys()) {
        if (!connected.has(id)) attemptsRef.current.delete(id);
      }
      for (const environment of machines) {
        const environmentId = environment.environmentId;
        if (loopbackEndpoint && environmentId !== hubEnvironmentId) continue;
        if (!connected.has(environmentId)) continue;
        const targetSettings = environment.serverConfig?.settings ?? null;
        // Never write before the first settings snapshot arrives; it would erase what the user set.
        if (targetSettings === null) continue;
        if (inFlightRef.current.has(environmentId)) continue;
        if (
          !writableProviders.has(environmentId) ||
          attemptsRef.current.get(environmentId) === attemptKey
        )
          continue;
        const plan = planSshMcpProvisionPatch({
          targetSettings,
          serverName: current.serverName,
          targetUrl,
          mcpToken: current.mcpToken,
          tokenFingerprint,
          lastSynced: syncState[environmentId],
        });
        if (plan.action !== "create" && plan.action !== "update") continue;
        let writable: boolean;
        try {
          writable = requiredScopesForServerSettingsPatch(plan.patch).every(
            (scope) => scope === AuthProvidersManageScope && writableProviders.has(environmentId),
          );
        } catch {
          continue;
        }
        // Skipping an unwritable machine keeps the run to what the session may do, without a 403.
        if (!writable || !claimSshMcpAttempt(attemptsRef.current, environmentId, attemptKey))
          continue;
        // The guard goes in before the dispatch, so two overlapping passes never write the same
        // machine twice, while each machine still gets its own request that cannot block the rest.
        inFlightRef.current.add(environmentId);
        void syncOne(environmentId, plan, targetUrl, tokenFingerprint, attemptKey);
      }
    },
  );

  // A machine that connects, delivers its settings snapshot, or reconnects changes the environments
  // atom, and React hands the latest phase and settings to this effect before it reconciles.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the environment atom tells this component a machine connected or delivered its settings
  useEffect(() => {
    if (!proxyEnabled || !revision) return;
    reconcile(provisionRef.current, environments, manageable, primaryEnvironmentId);
  }, [proxyEnabled, revision, environments, manageable, primaryEnvironmentId]);

  return null;
}
