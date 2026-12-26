import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ServerIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { mSource, msg, type M } from "gt-react";
import { bindTypedSshHosts, sshHostLink } from "./sshHostContext";

import {
  sshExtensionsActiveHere,
  listSshHosts,
  HUB_PROFILE_UPDATED_EVENT,
  probeHubProxyEnabled,
  SSH_HOSTS_UPDATED_EVENT,
  SSH_BROKER_CONFIG_UPDATED_EVENT,
  type SshHostSummary,
  type SshPermissionMode,
} from "./hubProfileSync";

/**
 * Everything the composer's `@` menu knows about Hub SSH hosts. Kept out of the upstream composer
 * files so a rebase only has to re-apply a handful of lines that call into this module.
 */
export interface SshHostComposerCommandItem {
  readonly id: string;
  readonly type: "ssh-host";
  readonly hostId: string;
  readonly targetRef?: string;
  readonly permissionMode: SshPermissionMode;
  readonly jumpHostLabel?: string;
  readonly label: string;
  readonly description: string;
}

const DEFAULT_SSH_PORT = 22;
const NO_HOSTS: ReadonlyArray<SshHostSummary> = [];

/** The broker's host list is the same for every `@` menu, so one fetch per page is enough. */
let cachedHosts: ReadonlyArray<SshHostSummary> | null = null;
let pendingHosts: Promise<ReadonlyArray<SshHostSummary>> | null = null;

/**
 * Bumped on every invalidation. A request that started before it must not write its answer back,
 * or a settings edit the user just saved would reappear as the previous host list.
 */
let cacheGeneration = 0;

/** Drops the cached list and any in-flight answer, so the next caller sees the broker's latest. */
export function invalidateSshHostsCache(): void {
  cacheGeneration += 1;
  cachedHosts = null;
  pendingHosts = null;
}

// The settings panel may edit hosts while no composer is on screen: keep this cache honest.
if (typeof window !== "undefined") {
  window.addEventListener(SSH_HOSTS_UPDATED_EVENT, invalidateSshHostsCache);
  window.addEventListener(SSH_BROKER_CONFIG_UPDATED_EVENT, invalidateSshHostsCache);
}

export function loadSshHosts(): Promise<ReadonlyArray<SshHostSummary>> {
  if (cachedHosts !== null) return Promise.resolve(cachedHosts);
  if (pendingHosts !== null) return pendingHosts;
  const generation = cacheGeneration;
  const request = (async (): Promise<ReadonlyArray<SshHostSummary>> => {
    // An official server serves no broker routes, so only a Hub with the proxy is worth asking.
    if (!(await probeHubProxyEnabled())) return NO_HOSTS;
    try {
      const response = await listSshHosts();
      const hosts = response.enabled ? response.hosts : NO_HOSTS;
      if (generation === cacheGeneration) cachedHosts = hosts;
      return hosts;
    } catch {
      // A 401 before sign-in or a broker that just restarted: keep nothing and let the next `@` retry.
      return NO_HOSTS;
    }
  })().finally(() => {
    if (pendingHosts === request) pendingHosts = null;
  });
  pendingHosts = request;
  return request;
}

/**
 * The hosts `@` can mention here: none behind a proxy base path, and none
 * until the settings panel or the broker reports at least one. Errors stay silent, as with the
 * stock composer triggers.
 */
export function useSshComposerHosts(active = true): ReadonlyArray<SshHostSummary> {
  const enabled = active && sshExtensionsActiveHere();
  const [hosts, setHosts] = useState<ReadonlyArray<SshHostSummary>>(() =>
    enabled ? (cachedHosts ?? NO_HOSTS) : NO_HOSTS,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the broker's host list lives outside React and changes when the settings panel edits it
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = () => {
      void loadSshHosts().then((next) => {
        if (!cancelled) setHosts(next);
      });
    };
    const invalidate = () => {
      invalidateSshHostsCache();
      load();
    };
    load();
    // Signing in is what turns a 401 into a host list, and the profile sync is what notices.
    window.addEventListener(SSH_HOSTS_UPDATED_EVENT, invalidate);
    window.addEventListener(SSH_BROKER_CONFIG_UPDATED_EVENT, invalidate);
    window.addEventListener(HUB_PROFILE_UPDATED_EVENT, invalidate);
    return () => {
      cancelled = true;
      window.removeEventListener(SSH_HOSTS_UPDATED_EVENT, invalidate);
      window.removeEventListener(SSH_BROKER_CONFIG_UPDATED_EVENT, invalidate);
      window.removeEventListener(HUB_PROFILE_UPDATED_EVENT, invalidate);
    };
  }, [enabled]);

  return enabled ? hosts : NO_HOSTS;
}

const permissionLabel = (m: M, mode: SshPermissionMode): string =>
  mode === "read-only"
    ? m(msg("Read-only"))
    : mode === "full"
      ? m(msg("Full"))
      : m(msg("Standard"));

/** Hosts may carry free-form tags; the summary type does not name them, so read them defensively. */
function tagsOf(host: SshHostSummary): ReadonlyArray<string> {
  const tags = (host as { readonly tags?: unknown }).tags;
  return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [];
}

function describeHost(host: SshHostSummary, jumpHostLabel: string | undefined, m: M): string {
  const endpoint =
    host.port === DEFAULT_SSH_PORT
      ? `${host.username}@${host.host}`
      : `${host.username}@${host.host}:${host.port}`;
  return [
    "SSH",
    jumpHostLabel === undefined ? null : m(msg`Jump: ${{ host: jumpHostLabel }}`),
    permissionLabel(m, host.permissionMode),
    endpoint,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

export function bindComposerSshHosts(text: string): string {
  return bindTypedSshHosts(text, cachedHosts ?? NO_HOSTS);
}

export function formatSshHostMentionReplacement(item: SshHostComposerCommandItem): string {
  return `${sshHostLink({ ...item, id: item.hostId })} `;
}

/** The menu entry names the host and the alias the composer inserts for it. */
function sshHostMenuLabel(host: SshHostSummary): string {
  return `${host.label} (@ssh:${host.id})`;
}

function hostItem(
  host: SshHostSummary,
  labelById: ReadonlyMap<string, string>,
  m: M,
): SshHostComposerCommandItem {
  const jumpHostLabel =
    host.jumpHostId === undefined ? undefined : (labelById.get(host.jumpHostId) ?? host.jumpHostId);
  return {
    id: `ssh-host:${host.id}`,
    type: "ssh-host",
    hostId: host.id,
    ...(host.targetRef ? { targetRef: host.targetRef } : {}),
    permissionMode: host.permissionMode,
    ...(jumpHostLabel === undefined ? {} : { jumpHostLabel }),
    label: sshHostMenuLabel(host),
    description: describeHost(host, jumpHostLabel, m),
  };
}

/** The upstream `@` menu caps its lists at eight rows; SSH hosts follow the same rule. */
const MAX_SSH_HOST_MENTIONS = 8;

/**
 * Matches an explicit SSH query: `@ssh`, `@ssh:` and `@ssh:prod` list the hosts the broker
 * manages. A bare `@` and a one-letter query stay with the stock file picker, which is what the
 * user typing `@src/` or `@s` means.
 */
export function matchComposerSshHostItems(
  hosts: ReadonlyArray<SshHostSummary>,
  query: string,
  m: M = mSource,
): ReadonlyArray<SshHostComposerCommandItem> {
  const typed = query.trim().toLowerCase().replace(/^@/u, "");
  const explicitSsh = typed === "ssh" || typed.startsWith("ssh:");
  const needle = typed.replace(/^ssh:/u, "");
  const labelById = new Map(hosts.map((host) => [host.id, host.label]));
  if (needle === "") {
    return explicitSsh
      ? hosts.slice(0, MAX_SSH_HOST_MENTIONS).map((host) => hostItem(host, labelById, m))
      : [];
  }
  // Short queries also match "ssh" so `@ss` narrows to the hosts; `@s` does not.
  const matchesSshLabel = needle.length >= 2 && "ssh".startsWith(needle);
  const prefixMatches: SshHostComposerCommandItem[] = [];
  const containsMatches: SshHostComposerCommandItem[] = [];
  for (const host of hosts) {
    const haystacks = [
      host.id,
      host.label,
      host.host,
      host.username,
      ...(matchesSshLabel ? ["ssh"] : []),
      ...tagsOf(host),
    ].map((value) => value.toLowerCase());
    if (haystacks.some((value) => value.startsWith(needle))) {
      prefixMatches.push(hostItem(host, labelById, m));
    } else if (haystacks.some((value) => value.includes(needle))) {
      containsMatches.push(hostItem(host, labelById, m));
    }
  }
  return [...prefixMatches, ...containsMatches].slice(0, MAX_SSH_HOST_MENTIONS);
}

/** The `@` menu icon: the same size and tone as the thread and environment entries. */
export function SshHostMenuIcon() {
  return <ServerIcon aria-hidden="true" className="size-4 shrink-0 text-secondary-label" />;
}

export interface QuickInsertEnvironmentItem {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly connected: boolean;
  readonly added: boolean;
}

/**
 * Paired and linked machines available for quick insertion, excluding the active environment and
 * deduplicating by environment id. Mirrors `matchComposerEnvironmentItems` without requiring a
 * non-empty query.
 */
export function listQuickInsertEnvironments(input: {
  readonly currentEnvironmentId: EnvironmentId;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly machines: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly addedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly query: string;
}): ReadonlyArray<QuickInsertEnvironmentItem> {
  const needle = input.query.trim().toLowerCase();
  const seen = new Set<EnvironmentId>();
  const items: QuickInsertEnvironmentItem[] = [];
  const push = (environmentId: EnvironmentId, label: string) => {
    if (environmentId === input.currentEnvironmentId || seen.has(environmentId)) return;
    seen.add(environmentId);
    if (
      needle !== "" &&
      !label.toLowerCase().includes(needle) &&
      !environmentId.toLowerCase().includes(needle)
    ) {
      return;
    }
    items.push({
      environmentId,
      label,
      machine: input.machines.get(environmentId) ?? "server",
      connected: input.connectedEnvironmentIds.has(environmentId),
      added: input.addedEnvironmentIds.has(environmentId),
    });
  };
  for (const environment of input.environments) {
    push(environment.environmentId, environment.label);
  }
  for (const [environmentId, label] of input.linkedEnvironments) {
    push(environmentId, label);
  }
  return items;
}
