import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { EnvironmentId } from "@t3tools/contracts";
import { extractProxyBasePath } from "@t3tools/shared/proxyBasePath";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef } from "react";

import { connectPairing } from "../connection/onboarding";
import { isElectron } from "../env";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import { peerLinkEnvironment } from "../state/peerLinks";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";

/** Where a Hub answers whether it serves its linked environments under `/proxy/env/<id>/`. */
const PROXY_PROBE_PATH = "/proxy/env/_enabled";

/** The Hub mints a code over the link, then the browser spends it on a pairing over the proxy. */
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
}

/**
 * The linked environments this browser may connect to on its own: those the Hub reaches at full
 * access, which this client is not already on or connecting to, and which this session has not
 * tried yet. A machine already on screen stays as it is, including this one.
 */
export function selectAutoConnectCandidates(input: {
  readonly primaryEnvironmentId: EnvironmentId;
  readonly links: ReadonlyArray<AutoConnectLinkSummary>;
  readonly existingEnvironments: ReadonlyArray<ExistingEnvironmentState>;
  readonly attemptedIds: ReadonlySet<string>;
}): ReadonlyArray<EnvironmentId> {
  const settled = new Set<string>();
  for (const environment of input.existingEnvironments) {
    if (environment.phase === "connected" || environment.phase === "connecting") {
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

/** The Hub serves each linked environment under its proxy mount, with a trailing slash. */
export function buildPeerProxyHost(origin: string, environmentId: EnvironmentId): string {
  return `${origin.replace(/\/+$/, "")}/proxy/env/${encodeURIComponent(environmentId)}/`;
}

const servesHttp = (location: Location): boolean =>
  location.protocol === "http:" || location.protocol === "https:";

/** A Hub without the proxy answers with an error or not at all, which is not worth a report. */
async function probeProxyEnabled(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  try {
    const response = await fetch(`${window.location.origin}${PROXY_PROBE_PATH}`, {
      credentials: "include",
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null && "enabled" in body && body.enabled === true;
  } catch {
    return false;
  }
}

/** One probe per Hub for the life of the page, so a remount mid-pairing asks it once. */
const proxyProbeAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(Effect.promise(probeProxyEnabled)).pipe(
    Atom.keepAlive,
    Atom.withLabel(`peer-proxy-probe:${environmentId}`),
  ),
);

const NO_PROXY_PROBE_ATOM = Atom.make(AsyncResult.initial<boolean>());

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

  const probe = useAtomValue(
    active && hubEnvironmentId !== null ? proxyProbeAtom(hubEnvironmentId) : NO_PROXY_PROBE_ATOM,
  );
  const proxyEnabled = AsyncResult.getOrElse(probe, () => false);

  const queriedEnvironmentId = active && proxyEnabled ? hubEnvironmentId : null;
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
    ) => {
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pairing and connecting reach the Hub and the machines it links, so its list decides when they start
  useEffect(() => {
    if (!active || !proxyEnabled || listed === null || hubEnvironmentId === null) return;
    autoConnect(hubEnvironmentId, listed.links, existingEnvironments);
  }, [active, proxyEnabled, listed, hubEnvironmentId, existingEnvironments]);

  return null;
}
