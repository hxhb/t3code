import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { extractProxyBasePath } from "@t3tools/shared/proxyBasePath";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { connectPairing } from "../connection/onboarding";
import { isElectron } from "../env";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import { peerLinkEnvironment } from "../state/peerLinks";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { probeHubProxyEnabledWithRetry } from "./hubProfileSync";

/** Where the Hub mints a code over the link, then the browser spends it on a pairing over the proxy. */
const CONNECT_TIMEOUT_MS = 30_000;

const QUIET = { reportFailure: false, reportDefect: false } as const;

export interface AutoConnectLinkSummary {
  readonly environmentId: EnvironmentId;
  readonly status: string;
  readonly access: string;
}

export interface ExistingEnvironmentState {
  readonly environmentId: EnvironmentId;
  readonly phase: string;
  readonly enabled: boolean;
}

/**
 * The linked environments this browser may connect to on its own: those the Hub reaches at full
 * access, which this client is not already on or reconnecting to, and which this session has not
 * tried yet. A machine already on screen stays as it is, including this one, and a machine the
 * user switched off or disconnected stays off: pairing it again would undo their choice.
 */
export function selectAutoConnectCandidates(input: {
  readonly primaryEnvironmentId: EnvironmentId;
  readonly links: ReadonlyArray<AutoConnectLinkSummary>;
  readonly existingEnvironments: ReadonlyArray<ExistingEnvironmentState>;
  readonly attemptedIds: ReadonlySet<string>;
}): ReadonlyArray<EnvironmentId> {
  const settled = new Set<string>();
  for (const environment of input.existingEnvironments) {
    if (
      environment.enabled === false ||
      environment.phase === "connected" ||
      environment.phase === "connecting" ||
      environment.phase === "reconnecting" ||
      environment.phase === "offline"
    ) {
      settled.add(environment.environmentId);
    }
  }
  const chosen = new Set<string>();
  const candidates: EnvironmentId[] = [];
  for (const link of input.links) {
    const environmentId = link.environmentId;
    if (link.status !== "reachable" || link.access !== "full-access") continue;
    if (environmentId === input.primaryEnvironmentId) continue;
    if (settled.has(environmentId) || input.attemptedIds.has(environmentId)) continue;
    if (chosen.has(environmentId)) continue;
    chosen.add(environmentId);
    candidates.push(environmentId);
  }
  return candidates;
}

/**
 * Drops attempts that no longer need to block a retry: a machine that connected, and one that fell
 * out of the Hub's reachable list. A machine that is reachable again after going offline may pair
 * again, and so may one that disconnected after a successful pairing.
 */
export function pruneAttemptedIds(input: {
  readonly attemptedIds: ReadonlySet<string>;
  readonly links: ReadonlyArray<AutoConnectLinkSummary>;
  readonly existingEnvironments: ReadonlyArray<ExistingEnvironmentState>;
}): ReadonlySet<string> {
  const reachable = new Set<string>();
  for (const link of input.links) {
    if (link.status === "reachable" && link.access === "full-access") {
      reachable.add(link.environmentId);
    }
  }
  const connected = new Set<string>();
  for (const environment of input.existingEnvironments) {
    if (environment.phase === "connected") connected.add(environment.environmentId);
  }
  const kept = new Set<string>();
  for (const environmentId of input.attemptedIds) {
    if (connected.has(environmentId) || !reachable.has(environmentId)) continue;
    kept.add(environmentId);
  }
  return kept;
}

/** The Hub serves each linked environment under its proxy mount, with a trailing slash. */
export function buildPeerProxyHost(origin: string, environmentId: EnvironmentId): string {
  return `${origin.replace(/\/+$/, "")}/proxy/env/${encodeURIComponent(environmentId)}/`;
}

const servesHttp = (location: Location): boolean =>
  location.protocol === "http:" || location.protocol === "https:";

/**
 * Connects this browser to every linked environment a Hub proxies, so a machine opened through the
 * Hub needs no "Connect to interact": the Hub hands out one pairing per machine and the browser
 * pairs through `/proxy/env/<id>/`, where that machine answers as itself.
 */
export function LinkedEnvironmentAutoConnector() {
  const primary = usePrimaryEnvironment();
  const { environments, isReady } = useEnvironments();
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, QUIET);
  const pair = useAtomCommand(connectPairing, QUIET);
  const attemptedIdsRef = useRef(new Set<string>());
  const inFlightRef = useRef(new Set<string>());
  const lastHubIdRef = useRef<string | null>(null);
  const [proxyEnabled, setProxyEnabled] = useState(false);

  const hubEnvironmentId = primary?.environmentId ?? null;
  const browsing = !isElectron && typeof window !== "undefined" ? window.location : null;
  // The desktop app links its own machines, a page already inside one serves that machine, and a
  // file or in-app origin has no Hub to ask.
  const active =
    browsing !== null &&
    servesHttp(browsing) &&
    extractProxyBasePath(browsing.pathname) === null &&
    isReady &&
    primary !== null &&
    primary.connection.phase === "connected" &&
    offersLinkedEnvironments(primary.serverConfig);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Hub answers this probe, and a 503 while it starts is worth retrying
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

  const readable = useEnvironmentsWithScope(environments, AuthAccessReadScope);
  const mayPair = useAtomValue(peerLinkEnvironment.pairClient.permissionAtom(hubEnvironmentId));

  const canList = hubEnvironmentId !== null && readable.has(hubEnvironmentId);
  const queriedEnvironmentId = active && proxyEnabled && canList ? hubEnvironmentId : null;
  const links = useEnvironmentQuery(
    queriedEnvironmentId === null
      ? null
      : peerLinkEnvironment.list({ environmentId: queriedEnvironmentId, input: {} }),
  );
  const listed = links.data;
  const existingEnvironments: ReadonlyArray<ExistingEnvironmentState> = environments.map(
    (environment) => ({
      environmentId: environment.environmentId,
      phase: environment.connection.phase,
      enabled: environment.entry.enabled,
    }),
  );

  /** One machine, tried alone: a failure or a timeout leaves the others to their own try. */
  const connectOne = async (
    hubId: EnvironmentId,
    targetEnvironmentId: EnvironmentId,
  ): Promise<void> => {
    try {
      const requested = await requestPairing(
        { environmentId: hubId, input: { environmentId: targetEnvironmentId } },
        { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) },
      );
      if (requested._tag !== "Success" || requested.value.type !== "credential") {
        console.warn("[peer-proxy-auto-connect] pairing request skipped", {
          targetEnvironmentId,
          result: requested._tag === "Success" ? requested.value.type : requested._tag,
        });
        return;
      }
      const host = buildPeerProxyHost(window.location.origin, targetEnvironmentId);
      const paired = await pair(
        {
          host,
          pairingCode: requested.value.credential,
          expectedEnvironmentId: targetEnvironmentId,
        },
        { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) },
      );
      if (paired._tag !== "Success") {
        console.warn("[peer-proxy-auto-connect] proxy pairing failed", {
          targetEnvironmentId,
          host,
          error: paired.cause,
        });
      }
    } catch (error) {
      console.warn("[peer-proxy-auto-connect] unexpected error", { targetEnvironmentId, error });
      // The id stays attempted, so this page gives up on that machine and a reload tries again.
    }
  };

  const autoConnect = useEffectEvent(
    (
      hubId: EnvironmentId,
      hubLinks: ReadonlyArray<AutoConnectLinkSummary>,
      existing: ReadonlyArray<ExistingEnvironmentState>,
      canPair: boolean,
    ) => {
      // A different Hub is a different set of machines, so this page's earlier attempts mean nothing.
      if (lastHubIdRef.current !== hubId) {
        lastHubIdRef.current = hubId;
        attemptedIdsRef.current.clear();
        inFlightRef.current.clear();
      }
      // A machine that connected or fell out of reach may need to pair again later.
      attemptedIdsRef.current = new Set(
        pruneAttemptedIds({
          attemptedIds: attemptedIdsRef.current,
          links: hubLinks,
          existingEnvironments: existing,
        }),
      );
      if (!canPair) return;
      const candidates = selectAutoConnectCandidates({
        primaryEnvironmentId: hubId,
        links: hubLinks,
        existingEnvironments: existing,
        attemptedIds: attemptedIdsRef.current,
      });
      for (const targetEnvironmentId of candidates) {
        if (inFlightRef.current.has(targetEnvironmentId)) continue;
        attemptedIdsRef.current.add(targetEnvironmentId);
        inFlightRef.current.add(targetEnvironmentId);
        void connectOne(hubId, targetEnvironmentId).finally(() => {
          inFlightRef.current.delete(targetEnvironmentId);
        });
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pairing and connecting reach the Hub and the machines it links, so its list and this session's scope decide when they start
  useEffect(() => {
    if (!active || !proxyEnabled || listed === null || hubEnvironmentId === null) return;
    autoConnect(hubEnvironmentId, listed.links, existingEnvironments, mayPair);
  }, [active, proxyEnabled, listed, hubEnvironmentId, existingEnvironments, mayPair]);

  return null;
}
