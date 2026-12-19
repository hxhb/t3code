import {
  AuthProvidersManageScope,
  requiredScopesForServerSettingsPatch,
  type EnvironmentId,
} from "@t3tools/contracts";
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
  fetchSshMcpProvision,
  hubExtensionsActiveHere,
  isLoopbackUrl,
  planSshMcpProvisionPatch,
  probeHubProxyEnabledWithRetry,
  readSshMcpSyncState,
  resolveEffectiveSshMcpEndpoint,
  SSH_BROKER_CONFIG_UPDATED_EVENT,
  SSH_HOSTS_UPDATED_EVENT,
  writeSshMcpSyncBookmark,
  type SshMcpProvisionPlan,
  type SshMcpProvisionResponse,
  type SshMcpSyncState,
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
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, QUIET);
  const manageable = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const [provision, setProvision] = useState<SshMcpProvisionResponse | null>(null);
  const inFlightRef = useRef(new Set<string>());
  const failedAttemptRef = useRef(new Map<string, string>());
  // The attempt key of the latest provision, so a token rotation mid-write gets a second try.
  const latestAttemptKeyRef = useRef("");
  const retriedAttemptRef = useRef(new Map<string, string>());
  const primaryEnvironmentId = primary?.environmentId ?? null;

  const active =
    hubExtensionsActiveHere() &&
    isReady &&
    primary !== null &&
    primary.connection.phase === "connected";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Hub answers this probe, so the page cannot know it earlier
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void probeHubProxyEnabledWithRetry().then((enabled) => {
      if (!cancelled) setProxyEnabled(enabled);
    });
    return () => {
      cancelled = true;
    };
  }, [active]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the token and its fingerprint come from the Hub, never from local state
  useEffect(() => {
    if (!active || !proxyEnabled) return;
    let cancelled = false;
    // A newer load supersedes an older one, so a slow reply cannot restore a stale token.
    let latestRequest = 0;
    const load = () => {
      const requestId = ++latestRequest;
      void fetchSshMcpProvision()
        .then((response) => {
          if (cancelled || requestId !== latestRequest) return;
          setProvision(response);
        })
        .catch((error: unknown) => {
          if (cancelled || requestId !== latestRequest) return;
          console.warn("[hub-ssh-mcp-sync] provision failed", { error });
          setProvision(null);
        });
    };
    load();
    const onConfigUpdated = () => {
      // A new token or endpoint deserves a fresh attempt on every machine.
      failedAttemptRef.current.clear();
      retriedAttemptRef.current.clear();
      load();
    };
    // The broker answers `no-hosts` until the user adds one; the first host changes that answer.
    const onHostsUpdated = () => load();
    window.addEventListener(SSH_BROKER_CONFIG_UPDATED_EVENT, onConfigUpdated);
    window.addEventListener(SSH_HOSTS_UPDATED_EVENT, onHostsUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener(SSH_BROKER_CONFIG_UPDATED_EVENT, onConfigUpdated);
      window.removeEventListener(SSH_HOSTS_UPDATED_EVENT, onHostsUpdated);
    };
  }, [active, proxyEnabled]);

  /** One machine, written alone: a slow link never holds up the machines after it. */
  const syncOne = async (
    environmentId: EnvironmentId,
    plan: SshMcpWritePlan,
    targetUrl: string,
    tokenFingerprint: string,
    attemptKey: string,
    syncState: SshMcpSyncState,
  ): Promise<void> => {
    try {
      const result = await updateSettings({
        environmentId,
        input: { patch: plan.patch },
      });
      if (result._tag === "Success") {
        writeSshMcpSyncBookmark(environmentId, { url: targetUrl, tokenFingerprint });
        syncState[environmentId] = { url: targetUrl, tokenFingerprint };
        failedAttemptRef.current.delete(environmentId);
      } else {
        failedAttemptRef.current.set(environmentId, attemptKey);
        console.warn("[hub-ssh-mcp-sync] settings update failed", { environmentId });
      }
    } catch (error) {
      failedAttemptRef.current.set(environmentId, attemptKey);
      console.warn("[hub-ssh-mcp-sync] settings update threw", { environmentId, error });
    } finally {
      inFlightRef.current.delete(environmentId);
      // A rotated token arrived while this write was in flight; the reconcile that saw it skipped
      // this machine, so give the new attempt one turn.
      const latestAttemptKey = latestAttemptKeyRef.current;
      if (
        latestAttemptKey !== "" &&
        latestAttemptKey !== attemptKey &&
        retriedAttemptRef.current.get(environmentId) !== latestAttemptKey
      ) {
        retriedAttemptRef.current.set(environmentId, latestAttemptKey);
        failedAttemptRef.current.delete(environmentId);
        // A fresh object makes the reconcile effect run again without waiting for a new provision.
        setProvision((current) => (current === null ? null : { ...current }));
      }
    }
  };

  const reconcile = useEffectEvent(
    (
      current: SshMcpProvisionResponse | null,
      machines: ReadonlyArray<EnvironmentPresentation>,
      writableProviders: ReadonlySet<EnvironmentId>,
      hubEnvironmentId: EnvironmentId,
    ) => {
      if (current === null || !current.available || !current.autoProvisionMcp) return;
      const targetUrl = resolveEffectiveSshMcpEndpoint(current.mcpEndpoint);
      // A loopback endpoint answers only on the Hub machine; a remote machine would hold an MCP
      // server it can never reach, so only the Hub gets that address.
      const loopbackEndpoint = isLoopbackUrl(targetUrl);
      const attemptKey = `${targetUrl}|${current.tokenFingerprint}`;
      latestAttemptKeyRef.current = attemptKey;
      const tokenFingerprint = current.tokenFingerprint;
      const syncState = readSshMcpSyncState();
      for (const environment of machines) {
        const environmentId = environment.environmentId;
        if (loopbackEndpoint && environmentId !== hubEnvironmentId) continue;
        if (environment.connection.phase !== "connected") {
          // A machine that dropped its connection may be rediscovered, so try again when it is back.
          failedAttemptRef.current.delete(environmentId);
          continue;
        }
        const targetSettings = environment.serverConfig?.settings ?? null;
        // Never write before the first settings snapshot arrives; it would erase what the user set.
        if (targetSettings === null) continue;
        if (inFlightRef.current.has(environmentId)) continue;
        if (failedAttemptRef.current.get(environmentId) === attemptKey) continue;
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
        if (!writable) continue;
        // The guard goes in before the dispatch, so two overlapping passes never write the same
        // machine twice, while each machine still gets its own request that cannot block the rest.
        inFlightRef.current.add(environmentId);
        void syncOne(environmentId, plan, targetUrl, tokenFingerprint, attemptKey, syncState);
      }
    },
  );

  // A machine that connects, delivers its settings snapshot, or reconnects changes the environments
  // atom, and React hands the latest phase and settings to this effect before it reconciles.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the environment atom tells this component a machine connected or delivered its settings
  useEffect(() => {
    if (!active || !proxyEnabled || primaryEnvironmentId === null) return;
    reconcile(provision, environments, manageable, primaryEnvironmentId);
  }, [active, proxyEnabled, provision, environments, manageable, primaryEnvironmentId]);

  return null;
}
