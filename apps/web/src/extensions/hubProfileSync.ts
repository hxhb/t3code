import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpServerVariable } from "@t3tools/contracts/agentTools";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ClientServerSettingsPatch,
  type ServerSettings,
  type ServerSettingsPatch,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import { isModelSelectionProviderEnabled } from "@t3tools/shared/serverSettings";
import { extractProxyBasePath } from "@t3tools/shared/proxyBasePath";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../appearanceFonts";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "../themePalette";
import { THREAD_AUTO_RESET_STORAGE_KEY } from "./threadAutoReset";

/** Where the Hub extension answers; see apps/server/src/peer/HubExtensions.ts. */
const HUB_PROXY_ENABLED_PATH = "/proxy/env/_enabled";
const HUB_PROFILE_PATH = "/proxy/hub/profile";
const HUB_SSH_CONFIG_PATH = "/proxy/hub/ssh/config";
const HUB_SSH_HEALTH_PATH = "/proxy/hub/ssh/health";
const HUB_SSH_HOSTS_PATH = "/proxy/hub/ssh/hosts";
/** Tests a host draft the Hub has not saved yet; the broker opens one throwaway connection. */
const HUB_SSH_HOSTS_TEST_PATH = "/proxy/hub/ssh/hosts/test";
const HUB_SSH_DETECT_PATH = "/proxy/hub/ssh/detect";

/** Where the Hub proxies MCP calls to a same-machine t3-ssh-broker, reachable from any machine. */
const HUB_SSH_MCP_PATH = "/proxy/hub/ssh/mcp";

/** Where the Hub hands a machine the SSH MCP token it should register. */
const HUB_SSH_MCP_PROVISION_PATH = "/proxy/hub/ssh/mcp-provision";

/** Where the Hub replaces the MCP token every machine's t3-ssh server holds. */
const HUB_SSH_ROTATE_MCP_TOKEN_PATH = "/proxy/hub/ssh/rotate-mcp-token";

/**
 * The one MCP server this fork keeps on every connected machine. It never travels through the
 * profile sync: its Authorization header is a secret, so HubSshMcpSync writes it per machine.
 */
export const HUB_SSH_MCP_SERVER_NAME = "t3-ssh";

/** Where a default install of t3-ssh-broker listens, and what its MCP endpoint looks like. */
export const DEFAULT_SSH_BROKER_URL = "http://127.0.0.1:3790";

export const deriveDefaultMcpEndpoint = (brokerUrl: string): string =>
  `${brokerUrl.trim().replace(/\/+$/u, "") || DEFAULT_SSH_BROKER_URL}/mcp`;

const normalizedHttpOrigin = (value: string): string | null => {
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
};

/**
 * Whether an address only answers on the machine that wrote it. A URL without a scheme is read as
 * http, so a broker address pasted as `127.0.0.1:3790` still counts.
 */
export function isLoopbackUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return false;
  const candidates = trimmed.includes("://") ? [trimmed] : [`http://${trimmed}`];
  for (const candidate of candidates) {
    let hostname: string;
    try {
      hostname = new URL(candidate).hostname.toLowerCase();
    } catch {
      continue;
    }
    const bare =
      hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    if (bare === "localhost" || bare === "127.0.0.1" || bare === "::1") return true;
  }
  return false;
}

/**
 * The MCP endpoint that works from any machine: this page's own Hub origin plus the SSH proxy path,
 * so a broker on loopback stays reachable without exposing a port. Outside a browser, or with an
 * origin that is not http(s), the answer is the local broker's own `/mcp`.
 */
export function defaultHubSshMcpEndpoint(origin?: string): string {
  if (origin === undefined && desktopSshOrigin) {
    const endpoint = new URL(HUB_SSH_MCP_PATH, desktopSshOrigin);
    endpoint.hostname = "127.0.0.1";
    return endpoint.href;
  }
  const candidate = origin ?? (typeof window === "undefined" ? undefined : window.location.origin);
  const normalized = candidate === undefined ? null : normalizedHttpOrigin(candidate);
  return normalized === null
    ? deriveDefaultMcpEndpoint(DEFAULT_SSH_BROKER_URL)
    : `${normalized}${HUB_SSH_MCP_PATH}`;
}

/** Local events that keep the settings panel, the sync component and the composer in step. */
export const HUB_PROFILE_UPDATED_EVENT = "t3code:hub-profile-updated";
export const SSH_HOSTS_UPDATED_EVENT = "t3code:ssh-hosts-updated";
const HUB_PROFILE_SYNC_STORAGE_KEY = "t3code:hub-profile-sync:v1";
export const SSH_BROKER_CONFIG_UPDATED_EVENT = "t3code:ssh-broker-config-updated";
/** Announces a finished per-machine bookmark write, so the panel can recount without a refetch. */
export const SSH_MCP_SYNC_UPDATED_EVENT = "t3code:ssh-mcp-sync-updated";
export const HUB_SSH_MCP_SYNC_STORAGE_KEY = "t3code:hub-ssh-mcp-sync:v1";

export interface HubProfileDocument {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly updatedAt: string;
  readonly clientSettings: Record<string, unknown> | null;
  readonly theme: Record<string, string | null>;
  readonly sharedServerSettings: Record<string, unknown> | null;
}

export interface HubProfileResponse {
  readonly exists: boolean;
  readonly profile: HubProfileDocument | null;
}

export interface HubProfileInput {
  readonly clientSettings: Record<string, unknown>;
  readonly theme: Record<string, string | null>;
  readonly sharedServerSettings: Record<string, unknown> | null;
  readonly expectedRevision?: number;
}

export interface HubProfileSyncState {
  readonly autoSync: boolean;
  readonly lastSyncedRevision: number;
}

const DEFAULT_HUB_PROFILE_SYNC_STATE: HubProfileSyncState = {
  autoSync: true,
  lastSyncedRevision: 0,
};

/** The narrow part of Storage the sync needs; unit tests pass their own. */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const browserStorage = (): KeyValueStorage | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

/** Only a browser page on a Hub serves these paths; the desktop app and proxied pages do not. */
export function hubExtensionsActiveHere(): boolean {
  if (typeof window === "undefined" || window.desktopBridge) return false;
  const location = window.location;
  if (location.protocol !== "http:" && location.protocol !== "https:") return false;
  return extractProxyBasePath(location.pathname) === null;
}

let proxyEnabledProbe: Promise<boolean> | null = null;
let desktopSshOrigin: string | null = null;

export function sshExtensionsActiveHere(): boolean {
  if (typeof window === "undefined" || !window.desktopBridge) return hubExtensionsActiveHere();
  return (
    window.desktopBridge.getClientPlatform() === "win32" &&
    window.desktopBridge.getLocalEnvironmentEnabled()
  );
}

async function fetchHub(path: string, init: RequestInit): Promise<Response> {
  if (typeof window === "undefined" || !window.desktopBridge) return fetch(path, init);
  if (!sshExtensionsActiveHere() || !path.startsWith("/proxy/hub/ssh/")) {
    throw new Error("Desktop SSH backend unavailable");
  }
  const token = await readDesktopPrimaryBearerToken();
  const primary = window.desktopBridge
    .getLocalEnvironmentBootstraps()
    .find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
  const origin = primary?.httpBaseUrl && normalizedHttpOrigin(primary.httpBaseUrl);
  if (!origin || !token) throw new Error("Desktop SSH session unavailable");
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(`${origin}${path}`, {
    ...init,
    credentials: "omit",
    headers,
    redirect: "error",
  });
  if (response.ok) desktopSshOrigin = origin;
  return response;
}

/**
 * The Hub answers this once per page; a Hub without the proxy errors or omits it. A 401 or 503
 * means the page is not signed in yet or the proxy just started, so that answer stays uncached and
 * the next caller asks again; only a definite answer is remembered.
 */
export function probeHubProxyEnabled(): Promise<boolean> {
  if (proxyEnabledProbe !== null) return proxyEnabledProbe;
  if (typeof window === "undefined") return Promise.resolve(false);
  const probe = (async (): Promise<boolean> => {
    try {
      const response = await fetchHub(
        window.desktopBridge
          ? "/proxy/hub/ssh/_enabled"
          : `${window.location.origin}${HUB_PROXY_ENABLED_PATH}`,
        {
          credentials: "include",
          signal: AbortSignal.timeout(10_000),
          redirect: "error",
        },
      );
      if (response.status === 401 || response.status === 503) {
        proxyEnabledProbe = null;
        return false;
      }
      if (!response.ok) return false;
      const body: unknown = await response.json().catch(() => null);
      return isRecord(body) && body["enabled"] === true;
    } catch {
      proxyEnabledProbe = null;
      return false;
    }
  })();
  proxyEnabledProbe = probe;
  return probe;
}

export function __resetHubProxyProbeForTests(): void {
  proxyEnabledProbe = null;
  desktopSshOrigin = null;
}

/** A Hub that is still starting answers 503, so a first page load retries before it gives up. */
const HUB_PROXY_PROBE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export interface HubProxyProbeRetryOptions {
  readonly delaysMs?: ReadonlyArray<number>;
  readonly sleep?: (ms: number) => Promise<void>;
}

const waitMs = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * The first probe runs before a slow Hub is ready, and a 401 before sign-in looks the same as a
 * Hub without the proxy. Retry a bounded number of times so neither answer permanently turns off
 * the extension; a definite answer makes the retry return on its first attempt.
 */
export async function probeHubProxyEnabledWithRetry(
  options: HubProxyProbeRetryOptions = {},
): Promise<boolean> {
  const delays = options.delaysMs ?? HUB_PROXY_PROBE_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? waitMs;
  for (let attempt = 0; ; attempt += 1) {
    if (await probeHubProxyEnabled()) return true;
    if (attempt >= delays.length) return false;
    await sleep(delays[attempt] ?? 0);
  }
}

export function readHubProfileSyncState(
  storage: KeyValueStorage | null = browserStorage(),
): HubProfileSyncState {
  if (storage === null) return DEFAULT_HUB_PROFILE_SYNC_STATE;
  try {
    const raw = storage.getItem(HUB_PROFILE_SYNC_STORAGE_KEY);
    if (raw === null) return DEFAULT_HUB_PROFILE_SYNC_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return DEFAULT_HUB_PROFILE_SYNC_STATE;
    const revision = parsed["lastSyncedRevision"];
    return {
      autoSync: parsed["autoSync"] !== false,
      lastSyncedRevision:
        typeof revision === "number" && Number.isFinite(revision) && revision > 0
          ? Math.trunc(revision)
          : 0,
    };
  } catch {
    return DEFAULT_HUB_PROFILE_SYNC_STATE;
  }
}

export function writeHubProfileSyncState(
  state: HubProfileSyncState,
  storage: KeyValueStorage | null = browserStorage(),
): void {
  if (storage === null) return;
  try {
    storage.setItem(HUB_PROFILE_SYNC_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // A full or disabled localStorage only costs the revision bookmark.
  }
}

/** What one machine already holds: the URL it was given and the token fingerprint it was given. */
export interface SshMcpSyncedBookmark {
  readonly url: string;
  readonly tokenFingerprint: string;
}

/** Keyed by environment id. Only the fingerprint is kept, never the token itself. */
export type SshMcpSyncState = Record<string, SshMcpSyncedBookmark>;

interface PendingSshMcpBookmark {
  readonly bookmark: SshMcpSyncedBookmark;
  /** The persisted value this write replaced, so another tab's newer value wins. */
  readonly previous: SshMcpSyncedBookmark | null;
}

/**
 * A page may be unable to persist its bookmark (for example, a full localStorage). Keep only the
 * entries this page failed to write; merging them must not replace another tab's newer snapshot.
 * The bookmark contains only the endpoint and token fingerprint, never the token itself.
 */
let pendingSshMcpBookmarks: Record<string, PendingSshMcpBookmark> = {};

export function __resetSshMcpSyncBookmarkMemoryForTests(): void {
  pendingSshMcpBookmarks = {};
}

const sameSshMcpBookmark = (left: SshMcpSyncedBookmark, right: SshMcpSyncedBookmark): boolean =>
  left.url === right.url && left.tokenFingerprint === right.tokenFingerprint;

const readPersistedSshMcpBookmarks = (
  storage: KeyValueStorage | null,
): { readonly raw: string | null; readonly state: SshMcpSyncState; readonly readable: boolean } => {
  let raw: string | null = null;
  let readable = storage !== null;
  try {
    raw = storage?.getItem(HUB_SSH_MCP_SYNC_STORAGE_KEY) ?? null;
  } catch {
    readable = false;
  }
  return { raw, state: parseSshMcpBookmarks(raw), readable };
};

const mergePendingSshMcpBookmarks = (
  persisted: SshMcpSyncState,
  readable: boolean,
): { readonly state: SshMcpSyncState; readonly applied: boolean } => {
  const state = { ...persisted };
  let applied = false;
  for (const [environmentId, pending] of Object.entries(pendingSshMcpBookmarks)) {
    const stored = persisted[environmentId];
    // A different persisted value means another tab has moved on; leave it authoritative.
    if (
      readable &&
      (stored === undefined
        ? pending.previous !== null
        : pending.previous === null || !sameSshMcpBookmark(stored, pending.previous))
    ) {
      continue;
    }
    state[environmentId] = pending.bookmark;
    applied = true;
  }
  return { state, applied };
};

export function readSshMcpBookmarkSnapshot(
  storage: KeyValueStorage | null = browserStorage(),
): string | null {
  const persisted = readPersistedSshMcpBookmarks(storage);
  const merged = mergePendingSshMcpBookmarks(persisted.state, persisted.readable);
  return merged.applied ? JSON.stringify(merged.state) : persisted.raw;
}

export function subscribeSshMcpBookmarks(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === HUB_SSH_MCP_SYNC_STORAGE_KEY || event.key === null) notify();
  };
  window.addEventListener(SSH_MCP_SYNC_UPDATED_EVENT, notify);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SSH_MCP_SYNC_UPDATED_EVENT, notify);
    window.removeEventListener("storage", onStorage);
  };
}

export function readSshMcpSyncState(storage: KeyValueStorage | null = browserStorage()) {
  const persisted = readPersistedSshMcpBookmarks(storage);
  return mergePendingSshMcpBookmarks(persisted.state, persisted.readable).state;
}

/** Whether this page has a bookmark it could not persist; its count is page-local. */
export function hasPageOnlySshMcpBookmarks(
  storage: KeyValueStorage | null = browserStorage(),
): boolean {
  const persisted = readPersistedSshMcpBookmarks(storage);
  return mergePendingSshMcpBookmarks(persisted.state, persisted.readable).applied;
}

export function parseSshMcpBookmarks(raw: string | null): SshMcpSyncState {
  const state: SshMcpSyncState = {};
  if (raw === null) return state;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return state;
    for (const [environmentId, bookmark] of Object.entries(parsed)) {
      if (!isRecord(bookmark)) continue;
      const url = bookmark["url"];
      const tokenFingerprint = bookmark["tokenFingerprint"];
      if (typeof url !== "string" || typeof tokenFingerprint !== "string") continue;
      state[environmentId] = { url, tokenFingerprint };
    }
  } catch {
    return {};
  }
  return state;
}

export function writeSshMcpSyncBookmark(
  environmentId: string,
  bookmark: SshMcpSyncedBookmark,
  storage: KeyValueStorage | null = browserStorage(),
): void {
  const persisted = readPersistedSshMcpBookmarks(storage);
  const merged = mergePendingSshMcpBookmarks(persisted.state, persisted.readable);
  const state = merged.state;
  const previous = state[environmentId];
  const pending = pendingSshMcpBookmarks[environmentId];
  const persistedBookmark = persisted.state[environmentId];
  if (
    pending !== undefined &&
    persisted.readable &&
    (persistedBookmark === undefined
      ? pending.previous !== null
      : pending.previous === null || !sameSshMcpBookmark(persistedBookmark, pending.previous))
  ) {
    // Another tab changed this entry after our write failed. Its persisted value wins.
    delete pendingSshMcpBookmarks[environmentId];
    return;
  }
  if (pending === undefined && previous !== undefined && sameSshMcpBookmark(previous, bookmark))
    return;
  state[environmentId] = { url: bookmark.url, tokenFingerprint: bookmark.tokenFingerprint };
  if (storage === null) {
    pendingSshMcpBookmarks[environmentId] = {
      bookmark,
      previous: pending?.previous ?? null,
    };
  } else {
    try {
      storage.setItem(HUB_SSH_MCP_SYNC_STORAGE_KEY, JSON.stringify(state));
      pendingSshMcpBookmarks = {};
    } catch {
      pendingSshMcpBookmarks[environmentId] = {
        bookmark,
        previous: pending?.previous ?? persisted.state[environmentId] ?? null,
      };
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SSH_MCP_SYNC_UPDATED_EVENT));
  }
}

/** The endpoint agents should call: the saved one, or the Hub proxy path when it is unset. */
export function resolveEffectiveSshMcpEndpoint(savedEndpoint: string, origin?: string): string {
  const trimmed = savedEndpoint.trim();
  return trimmed === "" ? defaultHubSshMcpEndpoint(origin) : trimmed;
}

export type SshMcpProvisionUnavailableReason =
  | "disabled"
  | "not-configured"
  | "no-hosts"
  | "mcp-token-unavailable";

/** What /proxy/hub/ssh/mcp-provision answers: the token to register, or why there is none. */
export type SshMcpProvisionResponse =
  | {
      readonly available: true;
      readonly mode: SshBrokerMode;
      readonly autoProvisionMcp: boolean;
      readonly serverName: string;
      readonly mcpEndpoint: string;
      readonly mcpToken: string;
      readonly tokenFingerprint: string;
    }
  | {
      readonly available: false;
      readonly reason: SshMcpProvisionUnavailableReason;
      readonly mode: SshBrokerMode;
      readonly autoProvisionMcp: boolean;
      readonly serverName: string;
      readonly mcpEndpoint: string;
    };

export function sshMcpSummary(response: SshMcpProvisionResponse) {
  const { available, serverName, mcpEndpoint } = response;
  return available
    ? ({ available, serverName, mcpEndpoint, tokenFingerprint: response.tokenFingerprint } as const)
    : ({ available, serverName, mcpEndpoint, reason: response.reason } as const);
}

/** The HTTP transport of an existing server, when it has one. */
const hasStoredHttpAuth = (headers: ReadonlyArray<McpServerVariable>): boolean =>
  headers.some(
    (header) =>
      header.name.toLowerCase() === "authorization" &&
      header.sensitive === true &&
      (header.valueRedacted === true || header.value.trim() !== ""),
  );

export type SshMcpProvisionPlan =
  | { readonly action: "up-to-date" }
  | { readonly action: "skip"; readonly reason: "non-http-conflict" }
  | {
      readonly action: "create" | "update";
      readonly serverName: string;
      readonly patch: ServerSettingsPatch;
    };

/** The server-side settings that should result from applying a create/update plan. */
export function sshMcpProvisionApplied(
  settings: ServerSettings,
  plan: Extract<SshMcpProvisionPlan, { readonly action: "create" | "update" }>,
): boolean {
  const intended = plan.patch.mcpServers?.[plan.serverName];
  if (!isRecord(intended)) return false;
  const transport = intended.transport;
  if (!isRecord(transport) || transport.type !== "http" || typeof transport.url !== "string") {
    return false;
  }
  const existing = settings.mcpServers[plan.serverName];
  if (existing === undefined || existing.transport.type !== "http") return false;
  // The server stores this URL as trimmed input; a trailing slash is not normalized away.
  return (
    existing.enabled === (typeof intended.enabled === "boolean" ? intended.enabled : true) &&
    existing.transport.url === transport.url &&
    hasStoredHttpAuth(existing.transport.headers)
  );
}

export function claimSshMcpAttempt(
  attempts: Map<string, string>,
  environmentId: string,
  attemptKey: string,
): boolean {
  if (attempts.get(environmentId) === attemptKey) return false;
  attempts.set(environmentId, attemptKey);
  return true;
}

/**
 * Decides what a machine needs so its t3-ssh server carries the current token, without ever
 * overwriting a same-name server the user runs over stdio or switching one off by hand.
 */
export function planSshMcpProvisionPatch(input: {
  readonly targetSettings: ServerSettings;
  readonly serverName: string;
  readonly targetUrl: string;
  readonly mcpToken: string;
  readonly tokenFingerprint: string;
  readonly lastSynced: SshMcpSyncedBookmark | undefined;
  readonly force?: boolean;
}): SshMcpProvisionPlan {
  const authorization = {
    name: "Authorization",
    value: `Bearer ${input.mcpToken}`,
    sensitive: true,
  };
  const existing = input.targetSettings.mcpServers[input.serverName];
  if (existing === undefined) {
    return {
      action: "create",
      serverName: input.serverName,
      patch: {
        mcpServers: {
          [input.serverName]: {
            enabled: true,
            transport: { type: "http", url: input.targetUrl, headers: [authorization] },
          },
        },
      } as unknown as ServerSettingsPatch,
    };
  }
  // A server the user runs another way is not ours to replace, whatever its name.
  if (existing.transport.type !== "http") {
    return { action: "skip", reason: "non-http-conflict" };
  }
  const urlMatches = existing.transport.url === input.targetUrl;
  const bookmarkMatches =
    input.lastSynced !== undefined &&
    input.lastSynced.url === input.targetUrl &&
    input.lastSynced.tokenFingerprint === input.tokenFingerprint;
  if (
    !input.force &&
    urlMatches &&
    hasStoredHttpAuth(existing.transport.headers) &&
    bookmarkMatches
  ) {
    return { action: "up-to-date" };
  }
  // Keep other headers the machine carries, and whether the user switched this server off.
  const headers = [
    ...existing.transport.headers.filter((header) => header.name.toLowerCase() !== "authorization"),
    authorization,
  ];
  return {
    action: "update",
    serverName: input.serverName,
    patch: {
      mcpServers: {
        [input.serverName]: {
          enabled: existing.enabled,
          transport: { type: "http", url: input.targetUrl, headers },
        },
      },
    } as unknown as ServerSettingsPatch,
  };
}

export type EnvironmentSshMcpStatus =
  | "synced"
  | "needs-sync"
  | "disabled-on-host"
  | "conflict"
  | "disconnected";

/** One machine against the token the Hub currently hands out, for the settings summary. */
export function inspectEnvironmentSshMcpStatus(input: {
  readonly connected: boolean;
  readonly targetSettings: ServerSettings | null;
  readonly serverName: string;
  readonly targetUrl: string;
  readonly tokenFingerprint: string | null;
  readonly lastSynced: SshMcpSyncedBookmark | undefined;
}): EnvironmentSshMcpStatus {
  if (!input.connected) return "disconnected";
  if (input.targetSettings === null) return "needs-sync";
  const existing = input.targetSettings.mcpServers[input.serverName];
  if (existing === undefined) return "needs-sync";
  if (existing.transport.type !== "http") return "conflict";
  const urlMatches = existing.transport.url === input.targetUrl;
  const bookmarkMatches =
    input.lastSynced !== undefined &&
    input.lastSynced.url === input.targetUrl &&
    input.tokenFingerprint !== null &&
    input.lastSynced.tokenFingerprint === input.tokenFingerprint;
  if (!urlMatches || !hasStoredHttpAuth(existing.transport.headers) || !bookmarkMatches) {
    return "needs-sync";
  }
  return existing.enabled ? "synced" : "disabled-on-host";
}

export function summarizeSshMcpSync(input: {
  readonly machines: ReadonlyArray<{
    readonly environmentId: string;
    readonly connection: { readonly phase: string };
    readonly serverConfig: { readonly settings: ServerSettings } | null;
  }>;
  readonly primaryId: string | null;
  readonly writable: ReadonlySet<string>;
  readonly serverName: string;
  readonly targetUrl: string;
  readonly tokenFingerprint: string | null;
  readonly bookmarks: SshMcpSyncState;
}) {
  let synced = 0;
  let pending = 0;
  const localOnly = isLoopbackUrl(input.targetUrl);
  for (const machine of input.machines) {
    if (localOnly && machine.environmentId !== input.primaryId) continue;
    if (machine.connection.phase !== "connected" || !machine.serverConfig?.settings) continue;
    const status = inspectEnvironmentSshMcpStatus({
      connected: true,
      targetSettings: machine.serverConfig.settings,
      serverName: input.serverName,
      targetUrl: input.targetUrl,
      tokenFingerprint: input.tokenFingerprint,
      lastSynced: input.bookmarks[machine.environmentId],
    });
    if (status === "synced" || status === "disabled-on-host") synced++;
    else if (status === "needs-sync" && input.writable.has(machine.environmentId)) pending++;
  }
  return { synced, pending, skipped: input.machines.length - synced - pending };
}
/**
 * The keys useTheme listens on, plus the fork's preferences. Custom themes replay before
 * `t3code:theme`, or the default flashes for a frame while useTheme can only resolve `system`.
 */
export const THEME_STORAGE_KEYS = [
  CUSTOM_THEMES_STORAGE_KEY,
  "t3code:theme",
  THEME_HALVES_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  TYPOGRAPHY_ADVANCED_STORAGE_KEY,
  "t3code:environment-themes:v1",
  THREAD_AUTO_RESET_STORAGE_KEY,
] as const;

export type ThemeStorageKey = (typeof THEME_STORAGE_KEYS)[number];
export type LocalThemeState = Record<ThemeStorageKey, string | null>;

export function readLocalThemeState(
  storage: KeyValueStorage | null = browserStorage(),
): LocalThemeState {
  const theme = {} as Record<ThemeStorageKey, string | null>;
  for (const key of THEME_STORAGE_KEYS) {
    theme[key] = null;
    if (storage === null) continue;
    try {
      theme[key] = storage.getItem(key);
    } catch {
      theme[key] = null;
    }
  }
  return theme;
}

/**
 * Writes only the keys that changed and replays each as a StorageEvent, which is how useTheme
 * learns about another tab's theme. Returns the keys that were written.
 */
export function applyLocalThemeState(
  theme: Readonly<Record<string, string | null>>,
  storage: KeyValueStorage | null = browserStorage(),
): ReadonlyArray<string> {
  if (storage === null) return [];
  const changed: string[] = [];
  for (const key of THEME_STORAGE_KEYS) {
    if (!Object.hasOwn(theme, key)) continue;
    const next = theme[key] ?? null;
    // A full or disabled localStorage only costs this key, never the rest of the sync.
    try {
      const current = storage.getItem(key);
      if (next === null) {
        if (current === null) continue;
        storage.removeItem(key);
        changed.push(key);
        continue;
      }
      if (current === next) continue;
      storage.setItem(key, next);
      changed.push(key);
    } catch {
      // QuotaExceededError and similar: keep applying the remaining keys.
    }
  }
  for (const key of changed) emitThemeStorageEvent(key, theme[key] ?? null, storage);
  return changed;
}

const emitThemeStorageEvent = (
  key: string,
  value: string | null,
  storage: KeyValueStorage,
): void => {
  if (typeof window === "undefined" || typeof StorageEvent !== "function") return;
  window.dispatchEvent(
    new StorageEvent("storage", {
      key,
      newValue: value,
      storageArea: storage as Storage,
      url: window.location.href,
    }),
  );
};

/**
 * Every setting two machines can share without carrying one machine's paths or secrets. Together
 * with HUB_LOCAL_ONLY_SERVER_SETTING_KEYS this covers every keyof ServerSettings, and the test file
 * fails when an upstream release adds a setting and this list misses it.
 */
export const HUB_SHARED_SERVER_SETTING_KEYS = [
  // Models and the preferences that pick them.
  "favorites",
  "providerModelPreferences",
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "speechPostProcessingModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  // General, agent and runtime behavior.
  "responseStreamingMode",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "defaultAutoPull",
  "agentFeedback",
  "continueThreadsAfterServerUpdate",
  "keepAwakeWhileAgentsWork",
  "enableAgentBrowserAccess",
  "enableProviderUpdateChecks",
  "autoUpdateProviders",
  "githubStarPromptDismissed",
  // Sidebar settling, snoozing, compaction and Labs feature switches.
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "idleCompaction",
  "threadGroupsEnabled",
  "workflowSkippedRunsKept",
  "promptSuggestionsEnabled",
  "backgroundCompactionEnabled",
  // Git, worktrees, storage, source control and review guides.
  "worktreeCleanup",
  "storageCleanup",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "ghqCloneLayout",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "reviewGuidesEnabled",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  "offeredSourceControlProviders",
  // Background activity intervals travel as milliseconds; see encodeSharedSetting.
  "backgroundActivity",
  // Speech preferences that hold no credential and no hardware.
  "speechModelUnloadTimeout",
  "speechProjectCustomWords",
  // Usage history, prices and the tools every machine installs.
  "usageHistoryRetentionDays",
  "usagePriceOverrides",
  "usageModelAliases",
  "disabledSkills",
  "disabledAgentMcpServers",
  "mcpServers",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

/** Single-machine state a shared profile must never overwrite. */
export const HUB_LOCAL_ONLY_SERVER_SETTING_KEYS = [
  // Machine identity and this machine's own paths.
  "environmentName",
  "environmentIcon",
  "worktreesDirectory",
  "previousWorktreesDirectories",
  "addProjectBaseDirectory",
  "fastWorktreeCheckout",
  // Project overrides keyed by this machine's ProjectIds.
  "projectSettingsOverrides",
  "projectScriptOverrides",
  "projectAutoPullOverrides",
  "projectAgentBrowserAccessOverrides",
  // Secrets, local providers, local devices and telemetry endpoints.
  "providerInstances",
  "textGenerators",
  "secretProviders",
  "cloudSpeechCredentials",
  "sourceControlHosts",
  "usageLimitSources",
  "deviceHosts",
  "easDeviceHosts",
  "simlockDeviceHosts",
  "deviceOnboardingCompleted",
  "observability",
  // Speech models and acceleration are downloaded per machine; a GPU id from another host turns
  // voice into a `missing-model` error or a crash.
  "speechModelId",
  "speechAcceleration",
  // Host security policy and host-run commands: each machine decides what it allows.
  "requireConnectDeviceApproval",
  "enablePreviewTunnel",
  "guestSharingEnabled",
  "workflowsEnabled",
  "defaultProjectScripts",
  "enableDeviceSupport",
  "enableAgentDeviceAccess",
  "deleteOldToolCalls",
  "eagerMcpServers",
  "telemetryTier",
  "telemetryTierUpdatedAt",
  // Runtime approvals, server-side maintenance flags, server-only fields and superseded keys.
  "dismissedMcpSignIns",
  "codexMcpToolApprovals",
  "projectSettingsFolded",
  "providerDisplayNamesMigrated",
  "compactIdleThreads",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "backgroundActivityProfile",
  "defaultTheme",
  "defaultThemeSetAt",
  "defaultAppearance",
  "defaultAppearanceSetAt",
  "defaultSidebarRowLayout",
  "defaultSidebarRowLayoutSetAt",
  "usageModelFilter",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

const MODEL_SELECTION_PATCH_KEYS = [
  "textGenerationModelSelection",
  "defaultModelSelection",
  "fallbackModelSelection",
  "speechPostProcessingModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
] as const;

/** ServerSettingsPatch takes a non-null map here, so a null entry is dropped rather than sent. */
const PATCH_REJECTS_NULL_KEYS: ReadonlySet<string> = new Set([
  "favorites",
  "providerModelPreferences",
]);

/** One client-writable field schema per key, so one bad value never costs the whole patch. */
const PATCH_FIELD_SCHEMAS = ClientServerSettingsPatch.fields as Readonly<
  Record<string, Schema.Codec<unknown, unknown> | undefined>
>;

/** Either the canonical value or the reason the field stayed out of the sync. */
type SettingCodecResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/**
 * Canonical JSON for one setting: Effect Durations become millisecond numbers, branded ids plain
 * strings. The Hub only ever stores what this returns.
 */
const encodeSharedSetting = (key: string, value: unknown): SettingCodecResult => {
  const schema = PATCH_FIELD_SCHEMAS[key];
  if (schema === undefined) return { ok: false };
  try {
    return { ok: true, value: Schema.encodeSync(schema)(value) };
  } catch {
    return { ok: false };
  }
};

/** The runtime value updateSettings expects, or a miss when this machine cannot read the field. */
const decodeSharedSetting = (key: string, value: unknown): SettingCodecResult => {
  const schema = PATCH_FIELD_SCHEMAS[key];
  if (schema === undefined) return { ok: false };
  try {
    return { ok: true, value: Schema.decodeUnknownSync(schema)(value) };
  } catch {
    return { ok: false };
  }
};

/**
 * Encodes every value it can and keeps the rest as-is, so two sides that hold the same setting in
 * different shapes (a Duration and its millisecond number) still compare equal.
 */
const jsonSafeSharedSettings = (
  settings: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    const encoded = encodeSharedSetting(key, value);
    safe[key] = encoded.ok ? encoded.value : value;
  }
  return safe;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Copies the shared whitelist out of one machine's settings. `mcpServers` keeps its non-secret
 * parts, since server-side redaction replaces every stored secret with an empty placeholder.
 */
export function extractSharedServerSettings(
  settings: ServerSettings | Readonly<Record<string, unknown>> | null | undefined,
): Record<string, unknown> {
  if (settings === null || settings === undefined) return {};
  const source = settings as Readonly<Record<string, unknown>>;
  const shared: Record<string, unknown> = {};
  for (const key of HUB_SHARED_SERVER_SETTING_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (value === undefined) continue;
    if (PATCH_REJECTS_NULL_KEYS.has(key) && value === null) continue;
    if (key === "mcpServers") {
      const sanitized = sanitizeMcpServersForSync(value);
      const encoded: Record<string, unknown> = {};
      for (const [name, config] of Object.entries(sanitized)) {
        const result = encodeSharedSetting(key, { [name]: config });
        if (result.ok && isRecord(result.value)) Object.assign(encoded, result.value);
      }
      if (Object.keys(encoded).length > 0) shared[key] = encoded;
      continue;
    }
    const encoded = encodeSharedSetting(key, value);
    if (encoded.ok) shared[key] = encoded.value;
  }
  return shared;
}

/**
 * Client preferences that describe one device: its microphones, its read-aloud voice, its
 * onboarding state and its screenshot hotkeys. They are never pushed, and a pull never overwrites
 * them, because the other machine's hardware and consent state mean nothing here.
 */
export const HUB_LOCAL_ONLY_CLIENT_SETTING_KEYS = [
  "voiceMicrophone",
  "voiceMicrophones",
  "readAloud",
  "onboardingCompletedAt",
  "labsWarningAccepted",
  "telemetryTier",
  "keepRunningInTray",
  "confirmQuit",
  "browserProfiles",
  "browserDefaultProfileId",
  "snapShotEnabled",
  "snapShotIncludeAccessibility",
  "snapShotShortcut",
  "snapShotPlaySound",
  "snapShotSound",
  "snapShotFlash",
  "snapShotAnimations",
] as const satisfies ReadonlyArray<keyof ClientSettings>;

const LOCAL_ONLY_CLIENT_SETTING_KEYS: ReadonlySet<string> = new Set(
  HUB_LOCAL_ONLY_CLIENT_SETTING_KEYS,
);

/** One client field schema per key, so one older or damaged value never spoils the rest. */
const CLIENT_SETTING_FIELD_SCHEMAS = ClientSettingsSchema.fields as Readonly<
  Record<string, Schema.Codec<unknown, unknown> | undefined>
>;

const decodeClientSetting = (key: string, value: unknown): SettingCodecResult => {
  const schema = CLIENT_SETTING_FIELD_SCHEMAS[key];
  if (schema === undefined) return { ok: false };
  try {
    return { ok: true, value: Schema.decodeUnknownSync(schema)(value) };
  } catch {
    return { ok: false };
  }
};

/**
 * The client settings another machine may share. A value this build cannot decode is dropped here,
 * before it reaches the Hub or local storage where it would fail every later read.
 */
export function extractSharedClientSettings(
  settings: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const shared: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (LOCAL_ONLY_CLIENT_SETTING_KEYS.has(key)) continue;
    const decoded = decodeClientSetting(key, value);
    if (decoded.ok) shared[key] = decoded.value;
  }
  return shared;
}

/** Only the client settings a profile really changes, so applying it does not echo every key. */
export function changedClientSettingsPatch(
  profileSettings: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(profileSettings)) {
    // The Hub may hold a key another machine wrote before this list existed.
    if (LOCAL_ONLY_CLIENT_SETTING_KEYS.has(key)) continue;
    if (!Object.hasOwn(DEFAULT_CLIENT_SETTINGS, key)) continue;
    const decoded = decodeClientSetting(key, value);
    if (!decoded.ok) continue;
    if (JSON.stringify(current[key]) === JSON.stringify(decoded.value)) continue;
    patch[key] = decoded.value;
  }
  return patch;
}

/**
 * Order-insensitive comparison of the canonical JSON both sides would send, so a Duration and the
 * millisecond number the Hub stored for it never look like a change.
 */
export function sharedSettingsMatch(
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
): boolean {
  const leftJson = jsonSafeSharedSettings(left);
  const rightJson = jsonSafeSharedSettings(right);
  const keys = new Set([...Object.keys(leftJson), ...Object.keys(rightJson)]);
  for (const key of keys) {
    if (JSON.stringify(leftJson[key]) !== JSON.stringify(rightJson[key])) return false;
  }
  return true;
}

/**
 * Keeps only the keys `patch` would actually change on the target. A filtered key that the machine
 * already holds would otherwise look like a pending change forever, and its schema would demand
 * scopes the user never asked for.
 */
export function onlyChangedSharedSettings(
  patch: Readonly<Record<string, unknown>>,
  targetSettings: ServerSettings | Readonly<Record<string, unknown>> | null | undefined,
): Record<string, unknown> {
  if (targetSettings === null || targetSettings === undefined) return { ...patch };
  const current = extractSharedServerSettings(targetSettings);
  const changed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    const before = Object.hasOwn(current, key) ? { [key]: current[key] } : {};
    if (!sharedSettingsMatch({ [key]: value }, before)) changed[key] = value;
  }
  return changed;
}

/**
 * A server only the machine that added it can run: a local command, or an endpoint on its own
 * loopback. Sending either to another machine leaves it with a path or a port it cannot reach.
 */
function isMachineLocalMcpServer(config: Record<string, unknown>): boolean {
  const transport = config["transport"];
  if (!isRecord(transport)) return false;
  if (transport["type"] === "stdio") return true;
  if (transport["type"] !== "http") return false;
  const url = transport["url"];
  return typeof url === "string" && isLoopbackUrl(url);
}

/** Drops variables the source server redacted, so a placeholder never replaces another machine's secret. */
export function sanitizeMcpServersForSync(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const sanitized: Record<string, unknown> = {};
  for (const [name, config] of Object.entries(value)) {
    // The Hub SSH server carries a per-machine secret; HubSshMcpSync writes it, never the profile.
    if (name === HUB_SSH_MCP_SERVER_NAME) continue;
    if (!isRecord(config)) continue;
    if (isMachineLocalMcpServer(config)) continue;
    const transport = config["transport"];
    const nextTransport = isRecord(transport) ? sanitizeMcpTransport(transport) : transport;
    sanitized[name] = {
      ...config,
      ...(nextTransport === undefined ? {} : { transport: nextTransport }),
    };
  }
  return sanitized;
}

function sanitizeMcpTransport(transport: Record<string, unknown>): Record<string, unknown> {
  if (transport["type"] === "stdio") {
    return { ...transport, env: sanitizeVariables(transport["env"]) };
  }
  if (transport["type"] === "http") {
    const oauth = transport["oauth"];
    return {
      ...transport,
      headers: sanitizeVariables(transport["headers"]),
      ...(isRecord(oauth) ? { oauth: sanitizeMcpOAuth(oauth) } : {}),
    };
  }
  return transport;
}

function sanitizeVariables(value: unknown): ReadonlyArray<unknown> {
  if (!Array.isArray(value)) return [];
  const kept: Array<unknown> = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (entry["sensitive"] === true || entry["valueRedacted"] === true) continue;
    kept.push(entry);
  }
  return kept;
}

function sanitizeMcpOAuth(oauth: Record<string, unknown>): Record<string, unknown> {
  const secret = oauth["clientSecret"];
  if (!isRecord(secret)) return oauth;
  if (secret["sensitive"] !== true && secret["valueRedacted"] !== true) return oauth;
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(oauth)) {
    if (key !== "clientSecret") sanitized[key] = entry;
  }
  return sanitized;
}

/**
 * Removes model selections the target machine cannot resolve, the way filterSharedServerPatch
 * does for live sync: an instance id that machine never configured would leave it with no model.
 */
export function filterHubServerPatchForEnvironment(
  patch: Readonly<Record<string, unknown>>,
  targetSettings?: ServerSettings | null,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    // A profile written before the null guard still holds a null map, which the patch rejects.
    if (PATCH_REJECTS_NULL_KEYS.has(key) && value === null) continue;
    filtered[key] = value;
  }
  if (targetSettings !== null && targetSettings !== undefined) {
    dropUnresolvableModelSelections(filtered, targetSettings);
    dropServersTheTargetAlreadyRuns(filtered, targetSettings);
  }
  const runtime: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filtered)) {
    const decoded = decodeSharedSetting(key, value);
    if (decoded.ok) runtime[key] = decoded.value;
  }
  return runtime;
}

/** An instance id the target machine never configured would leave it with no model at all. */
function dropUnresolvableModelSelections(
  patch: Record<string, unknown>,
  targetSettings: ServerSettings,
): void {
  for (const key of MODEL_SELECTION_PATCH_KEYS) {
    const selection = patch[key];
    if (!isRecord(selection)) continue;
    const instanceId = selection["instanceId"];
    const model = selection["model"];
    if (typeof instanceId !== "string" || typeof model !== "string") continue;
    const resolved: ModelSelection = { instanceId: ProviderInstanceId.make(instanceId), model };
    if (!isModelSelectionProviderEnabled(targetSettings, resolved)) delete patch[key];
  }
}

function dropServersTheTargetAlreadyRuns(
  patch: Record<string, unknown>,
  targetSettings: ServerSettings,
): void {
  const servers = patch["mcpServers"];
  if (!isRecord(servers)) return;
  // A machine that already runs a server keeps its own secrets; only new servers are added.
  const added: Record<string, unknown> = {};
  for (const [name, config] of Object.entries(servers)) {
    // A stale t3-ssh entry has no Authorization header; only HubSshMcpSync may write that name.
    if (name === HUB_SSH_MCP_SERVER_NAME) continue;
    // A profile written before the local-only filter still holds a stdio or loopback server.
    if (isRecord(config) && isMachineLocalMcpServer(config)) continue;
    if (!Object.hasOwn(targetSettings.mcpServers, name)) added[name] = config;
  }
  if (Object.keys(added).length === 0) delete patch["mcpServers"];
  else patch["mcpServers"] = added;
}

/** Carries the Hub's status and JSON body, and its message is the Hub's own sentence. */
export class HubRequestError extends Schema.TaggedError<HubRequestError>()("HubRequestError", {
  status: Schema.Number,
  detail: Schema.String,
  body: Schema.Unknown,
}) {
  override get message(): string {
    return this.detail;
  }
}

const isHubRequestError = Schema.is(HubRequestError);

const errorDetailFrom = (body: unknown): string =>
  isRecord(body) && typeof body["error"] === "string"
    ? body["error"]
    : mSource(msg("The Hub request did not succeed."));

async function requestHubJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const timeout = AbortSignal.timeout(45_000);
  const response = await fetchHub(path, {
    credentials: "include",
    cache: "no-store",
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    redirect: "error",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
  });
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4 * 1024 * 1024) {
          await reader.cancel();
          throw new Error("Hub response exceeds 4 MiB");
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  let body: unknown = null;
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    throw new HubRequestError({
      status: response.status,
      detail: errorDetailFrom(body),
      body,
    });
  }
  return body as T;
}

export async function fetchHubProfile(): Promise<HubProfileResponse> {
  return requestHubJson<HubProfileResponse>(HUB_PROFILE_PATH);
}

export async function putHubProfile(input: HubProfileInput): Promise<HubProfileResponse> {
  return requestHubJson<HubProfileResponse>(HUB_PROFILE_PATH, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** The profile a 409 carries, so a caller can rebase on it instead of losing the write. */
export function hubProfileFromConflict(error: unknown): HubProfileDocument | null {
  if (!isHubRequestError(error) || error.status !== 409) return null;
  if (!isRecord(error.body)) return null;
  const profile = error.body["profile"];
  return isRecord(profile) ? (profile as unknown as HubProfileDocument) : null;
}

/**
 * Our payload is the whole local state, so a 409 only means the Hub moved on: re-sending it over
 * the revision the conflict carries merges in one step instead of asking the user to push again.
 */
export async function putHubProfileWithConflictRetry(
  payload: HubProfileInput,
): Promise<HubProfileResponse> {
  try {
    return await putHubProfile(payload);
  } catch (error) {
    const conflicted = hubProfileFromConflict(error);
    if (conflicted === null) throw error;
    return putHubProfile({ ...payload, expectedRevision: conflicted.revision });
  }
}

export function emitHubProfileUpdated(profile?: HubProfileDocument | null): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<HubProfileDocument | null>(HUB_PROFILE_UPDATED_EVENT, {
      detail: profile ?? null,
    }),
  );
}

export function emitSshHostsUpdated(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(SSH_HOSTS_UPDATED_EVENT));
}

/** Tells the settings panel and HubSshMcpSync that the broker config or its token changed. */
export function emitSshBrokerConfigUpdated(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(SSH_BROKER_CONFIG_UPDATED_EVENT));
}

export type SshPermissionMode = "read-only" | "standard" | "full";
export type SshAuthType = "password" | "private-key";

/** Host key verification handed to OpenSSH as `StrictHostKeyChecking`. */
export type SshHostKeyPolicy = "no" | "accept-new" | "yes";

/** The Hub runs its own broker, or reaches a separate t3-ssh-broker process. */
export type SshBrokerMode = "builtin" | "external";

export interface SshBrokerConfigView {
  readonly mode: SshBrokerMode;
  readonly enabled: boolean;
  readonly brokerUrl: string;
  readonly hasAdminToken: boolean;
  readonly hasMcpToken: boolean;
  readonly mcpEndpoint: string;
  readonly autoProvisionMcp: boolean;
}

export interface SshBrokerConfigInput {
  /** Omitted keeps the saved mode. */
  readonly mode?: SshBrokerMode;
  readonly enabled?: boolean;
  readonly brokerUrl?: string;
  readonly mcpEndpoint?: string;
  readonly autoProvisionMcp?: boolean;
  /** Omitted keeps the saved token; an empty string clears it. Never read back. */
  readonly adminToken?: string;
}

export interface SshBrokerHealth {
  readonly ok: boolean;
  readonly configured: boolean;
  readonly hostCount: number | null;
  readonly version: string | null;
  readonly error: string | null;
}

/** Why a local broker was not adopted: silent, listening without a readable token, or absent. */
export type SshBrokerDetectReason = "broker-unreachable" | "token-not-readable" | "not-found";

export interface SshBrokerDetectResult {
  readonly ok: boolean;
  readonly detected: boolean;
  readonly reason?: SshBrokerDetectReason;
  readonly config?: SshBrokerConfigView;
  readonly health?: SshBrokerHealth;
  readonly error?: string;
}

export interface SshHostSummary {
  readonly targetRef?: string;
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly authType: SshAuthType;
  readonly hasPassword: boolean;
  readonly hasPrivateKey: boolean;
  readonly hasPassphrase: boolean;
  readonly privateKeyPath?: string;
  readonly jumpHostId?: string;
  readonly permissionMode: SshPermissionMode;
  readonly allowedCommands?: ReadonlyArray<string>;
  readonly blockedPatterns?: ReadonlyArray<string>;
  readonly defaultCwd?: string;
  readonly description?: string;
  readonly strictHostKeyChecking?: SshHostKeyPolicy;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface SshHostsResponse {
  readonly enabled: boolean;
  readonly hosts: ReadonlyArray<SshHostSummary>;
}

export interface SshHostWriteInput {
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly authType: SshAuthType;
  readonly password?: string | null;
  readonly privateKey?: string | null;
  /** Omitted keeps the saved passphrase. */
  readonly passphrase?: string | null;
  /** Read the key from this path on the Hub's machine; `null` clears a saved path. */
  readonly privateKeyPath?: string | null;
  readonly strictHostKeyChecking?: SshHostKeyPolicy;
  readonly jumpHostId?: string | null;
  readonly permissionMode: SshPermissionMode;
  readonly defaultCwd?: string;
  readonly description?: string;
  readonly blockedPatterns?: ReadonlyArray<string>;
  readonly allowedCommands?: ReadonlyArray<string>;
}

export interface SshConnectionTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly banner?: string;
  readonly error?: string;
}

export async function fetchSshBrokerConfig(): Promise<SshBrokerConfigView> {
  return requestHubJson<SshBrokerConfigView>(HUB_SSH_CONFIG_PATH);
}

export async function saveSshBrokerConfig(
  input: SshBrokerConfigInput,
): Promise<SshBrokerConfigView> {
  return requestHubJson<SshBrokerConfigView>(HUB_SSH_CONFIG_PATH, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** The token a machine should register, or the reason the Hub cannot hand one out. */
export async function fetchSshMcpProvision(signal?: AbortSignal): Promise<SshMcpProvisionResponse> {
  return requestHubJson<SshMcpProvisionResponse>(
    HUB_SSH_MCP_PROVISION_PATH,
    signal ? { signal } : {},
  );
}

/** Replaces the MCP token in one step; every machine picks the new one up on its next sync. */
export async function rotateSshMcpToken(): Promise<{
  readonly ok: true;
  readonly tokenFingerprint: string;
}> {
  return requestHubJson<{ readonly ok: true; readonly tokenFingerprint: string }>(
    HUB_SSH_ROTATE_MCP_TOKEN_PATH,
    { method: "POST" },
  );
}

const isSshBrokerDetectReason = (value: unknown): value is SshBrokerDetectReason =>
  value === "broker-unreachable" || value === "token-not-readable" || value === "not-found";

const sshBrokerDetectResultFrom = (body: Record<string, unknown>): SshBrokerDetectResult => {
  const reason = body["reason"];
  const config = body["config"];
  const health = body["health"];
  return {
    ok: body["ok"] === true,
    detected: body["detected"] === true,
    ...(isSshBrokerDetectReason(reason) ? { reason } : {}),
    ...(isRecord(config) ? { config: config as unknown as SshBrokerConfigView } : {}),
    ...(isRecord(health) ? { health: health as unknown as SshBrokerHealth } : {}),
    ...(typeof body["error"] === "string" ? { error: body["error"] } : {}),
  };
};

/**
 * The Hub looks for a t3-ssh-broker on this machine, keeps the token it finds, and answers with the
 * saved config. Only loopback brokers qualify, so a refusal is the Hub's own sentence, not a crash.
 */
export async function detectLocalSshBroker(input?: {
  readonly brokerUrl?: string;
  readonly mcpEndpoint?: string;
}): Promise<SshBrokerDetectResult> {
  try {
    const body = await requestHubJson<Record<string, unknown>>(HUB_SSH_DETECT_PATH, {
      method: "POST",
      body: JSON.stringify({
        ...(input?.brokerUrl === undefined ? {} : { brokerUrl: input.brokerUrl }),
        ...(input?.mcpEndpoint === undefined ? {} : { mcpEndpoint: input.mcpEndpoint }),
      }),
    });
    return sshBrokerDetectResultFrom(body);
  } catch (error) {
    return {
      ok: false,
      detected: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Turns a host name or display name into the @ssh alias the broker accepts. */
export function deriveSshHostAlias(value: string): string {
  const trimmed = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[-._]+/u, "")
    .slice(0, 64)
    .replace(/[-.]+$/u, "");
  return /^[a-z0-9]/u.test(trimmed) ? trimmed : "";
}

export async function fetchSshBrokerHealth(): Promise<SshBrokerHealth> {
  try {
    const body = await requestHubJson<Record<string, unknown>>(HUB_SSH_HEALTH_PATH);
    return {
      ok: body["ok"] === true,
      configured: body["configured"] !== false,
      hostCount: typeof body["hostCount"] === "number" ? body["hostCount"] : null,
      version: typeof body["version"] === "string" ? body["version"] : null,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      configured: !(isHubRequestError(error) && error.status === 503),
      hostCount: null,
      version: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function listSshHosts(signal?: AbortSignal): Promise<SshHostsResponse> {
  const body = await requestHubJson<Record<string, unknown>>(HUB_SSH_HOSTS_PATH, {
    signal: signal ?? null,
  });
  const hosts = Array.isArray(body["hosts"])
    ? (body["hosts"] as ReadonlyArray<SshHostSummary>)
    : [];
  return { enabled: body["enabled"] !== false, hosts };
}

export async function createSshHost(input: SshHostWriteInput): Promise<SshHostSummary> {
  const body = await requestHubJson<Record<string, unknown>>(HUB_SSH_HOSTS_PATH, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return body["host"] as SshHostSummary;
}

export async function updateSshHost(input: SshHostWriteInput): Promise<SshHostSummary> {
  const body = await requestHubJson<Record<string, unknown>>(
    `${HUB_SSH_HOSTS_PATH}/${encodeURIComponent(input.id)}`,
    { method: "PUT", body: JSON.stringify(input) },
  );
  return body["host"] as SshHostSummary;
}

export async function deleteSshHost(id: string): Promise<void> {
  await requestHubJson<unknown>(`${HUB_SSH_HOSTS_PATH}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function testSshHost(id: string): Promise<SshConnectionTestResult> {
  return requestHubJson<SshConnectionTestResult>(
    `${HUB_SSH_HOSTS_PATH}/${encodeURIComponent(id)}/test`,
    { method: "POST" },
  );
}

/** Opens one connection with the draft's own credentials, so a typo never becomes a saved host. */
export async function testSshHostDraft(input: SshHostWriteInput): Promise<SshConnectionTestResult> {
  return requestHubJson<SshConnectionTestResult>(HUB_SSH_HOSTS_TEST_PATH, {
    method: "POST",
    body: JSON.stringify(input),
  });
}
