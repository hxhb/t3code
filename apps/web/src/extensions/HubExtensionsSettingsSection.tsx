import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { ClientSettingsPatch } from "@t3tools/contracts/settings";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  CopyIcon,
  PencilIcon,
  PlusIcon,
  RadarIcon,
  RefreshCwIcon,
  Settings2Icon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useStableCallback } from "../hooks/useStableCallback";
import { T, useGT } from "gt-react";

import { requestConfirmDialog } from "../confirmDialog";
import { DesktopNetworkSettings } from "./DesktopNetworkSettings";
import { isElectron } from "../env";
import { useLocalServicePreviewSetting } from "./localServicePreview";
import { getClientSettings, persistClientSettingsPatch } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useVisibleThreadShells } from "../state/entities";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import {
  primaryServerConfigAtom,
  primaryServerSettingsAtom,
  serverEnvironment,
} from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { toastManager } from "../components/ui/toast";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { CollapsibleSectionHeader } from "../components/ui/collapsible-section-header";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "../components/settings/itemRows";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { filterPatchByHeldScopes, useSettingsWriteSets } from "./HubClientProfileSync";
import {
  applyLocalThemeState,
  changedClientSettingsPatch,
  createSshHost,
  DEFAULT_SSH_BROKER_URL,
  deleteSshHost,
  defaultHubSshMcpEndpoint,
  deriveSshHostAlias,
  detectLocalSshBroker,
  emitHubProfileUpdated,
  emitSshBrokerConfigUpdated,
  emitSshHostsUpdated,
  extractSharedClientSettings,
  extractSharedServerSettings,
  fetchHubProfile,
  fetchSshBrokerConfig,
  fetchSshBrokerHealth,
  fetchSshMcpProvision,
  filterHubServerPatchForEnvironment,
  hasPageOnlySshMcpBookmarks,
  hubExtensionsActiveHere,
  sshExtensionsActiveHere,
  HUB_SSH_MCP_SERVER_NAME,
  HUB_PROFILE_UPDATED_EVENT,
  summarizeSshMcpSync,
  isRecord,
  isLoopbackUrl,
  listSshHosts,
  onlyChangedSharedSettings,
  planSshMcpProvisionPatch,
  probeHubProxyEnabled,
  putHubProfileWithConflictRetry,
  readHubProfileSyncState,
  readLocalThemeState,
  readSshMcpSyncState,
  resolveEffectiveSshMcpEndpoint,
  rotateSshMcpToken,
  saveSshBrokerConfig,
  SSH_HOSTS_UPDATED_EVENT,
  sshMcpProvisionApplied,
  subscribeSshMcpBookmarks,
  readSshMcpBookmarkSnapshot,
  parseSshMcpBookmarks,
  testSshHost,
  testSshHostDraft,
  updateSshHost,
  writeHubProfileSyncState,
  writeSshMcpSyncBookmark,
  type HubProfileSyncState,
  type SshAuthType,
  type SshBrokerMode,
  type SshBrokerConfigView,
  type SshBrokerDetectReason,
  type SshBrokerHealth,
  type SshConnectionTestResult,
  type SshHostKeyPolicy,
  type SshHostSummary,
  type SshHostWriteInput,
  sshMcpSummary,
  type SshMcpProvisionUnavailableReason,
  type SshPermissionMode,
} from "./hubProfileSync";
import {
  setThreadAutoResetRule,
  updateThreadAutoResetConfig,
  useThreadAutoResetConfig,
  type ThreadAutoResetConfig,
  type ThreadAutoResetRule,
} from "./threadAutoReset";
import {
  updateGitHistoryConfig,
  useGitHistoryConfig,
  windowsForkDesktopGitHistoryActive,
} from "./gitHistory";
import { useHubProxyHistoryAvailable } from "./gitHistorySurface";

const aliasOf = (id: string): string => "@ssh:" + id;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function HubExtensionsSettingsSection() {
  const [enabled, setEnabled] = useState(false);
  const hubHistoryAvailable = useHubProxyHistoryAvailable();
  const showGitHistorySettings = windowsForkDesktopGitHistoryActive() || hubHistoryAvailable;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- whether this Hub serves the proxy is only known from its answer
  useEffect(() => {
    if (!sshExtensionsActiveHere()) return;
    let cancelled = false;
    void probeHubProxyEnabled().then((value) => {
      if (!cancelled) setEnabled(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      {enabled ? (
        <>
          {hubExtensionsActiveHere() ? <HubProfileSyncSettings /> : null}
          <SshBrokerSettings />
        </>
      ) : null}
      {showGitHistorySettings ? <GitHistorySettings /> : null}
      {!isElectron ? <LocalServicePreviewSettings /> : null}
      <ThreadAutoResetSettings />
      {window.desktopBridge?.setBackendNetwork ? <DesktopNetworkSettings /> : null}
    </>
  );
}

export function LocalServicePreviewSettings() {
  const gt = useGT();
  const [enabled, setEnabled] = useLocalServicePreviewSetting();
  const title = gt`Preview local service links`;
  return (
    <SettingsSection title={gt`Browser enhancements`}>
      <SettingsRow
        title={title}
        description={gt`Open localhost and loopback links from chat and the terminal in the thread environment's browser. Ctrl-click or Command-click to use your default browser.`}
        control={<Switch aria-label={title} checked={enabled} onCheckedChange={setEnabled} />}
      />
    </SettingsSection>
  );
}

function GitHistorySettings() {
  const gt = useGT();
  const config = useGitHistoryConfig();
  return (
    <SettingsSection title={gt`Repository history`}>
      <SettingsRow
        title={gt`Git commit history`}
        description={gt`Use the History button in the Diff toolbar or the right panel's + menu to browse and search Git commits and inspect file changes without changing your checkout.`}
        control={
          <Switch
            aria-label={gt`Show repository history in the right panel`}
            checked={config.enabled}
            onCheckedChange={(checked) =>
              updateGitHistoryConfig(() => ({ schemaVersion: 1, enabled: checked === true }))
            }
          />
        }
      />
    </SettingsSection>
  );
}

const threadAutoResetModeLabel = (
  gt: ReturnType<typeof useGT>,
  rule: ThreadAutoResetRule,
): string =>
  rule.mode === "daily"
    ? gt`Daily at ${{ time: `${String(rule.dailyHour).padStart(2, "0")}:00` }}`
    : gt`After ${{ hours: String(rule.idleHours) }} idle hours`;

const threadIdFromKey = (key: string): string => {
  const separator = key.indexOf(":");
  return separator === -1 ? key : key.slice(separator + 1);
};

function ThreadAutoResetSettings() {
  const gt = useGT();
  const config = useThreadAutoResetConfig();
  const threads = useVisibleThreadShells();
  const titleByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      thread.title,
    ]),
  );
  const entries = Object.entries(config.threads).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const updateDefaults = (
    patch: Partial<
      Pick<ThreadAutoResetConfig, "defaultMode" | "defaultDailyHour" | "defaultIdleHours">
    >,
  ) => {
    updateThreadAutoResetConfig((current) => ({ ...current, ...patch }));
  };

  return (
    <SettingsSection title={gt`Thread auto-reset`}>
      <SettingsRow
        title={gt`Auto-reset thread context`}
        description={gt`When on, the composer shows a timer button for each thread. Turning a thread on starts a fresh context on a daily schedule or after an idle timeout.`}
        control={
          <Switch
            aria-label={gt`Show the auto-reset control in the composer`}
            checked={config.enabled}
            onCheckedChange={(checked) =>
              updateThreadAutoResetConfig((current) => ({
                ...current,
                enabled: checked === true,
              }))
            }
          />
        }
      />
      {config.enabled ? (
        <>
          <SettingsRow
            title={gt`Default mode`}
            description={gt`New threads start with this rule. Each thread can switch it later.`}
            control={
              <Select
                value={config.defaultMode}
                onValueChange={(value) =>
                  updateDefaults({ defaultMode: value === "idle" ? "idle" : "daily" })
                }
              >
                <SelectTrigger aria-label={gt`Default auto-reset mode`} className="w-48">
                  <SelectValue>
                    {() => (config.defaultMode === "idle" ? gt`After idle` : gt`Daily`)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  <SelectItem value="daily">{gt`Daily`}</SelectItem>
                  <SelectItem value="idle">{gt`After idle`}</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            title={gt`Default reset time`}
            description={gt`Local time for daily resets. 04:00 keeps a conversation that is still going at midnight.`}
            control={
              <Select
                value={String(config.defaultDailyHour)}
                onValueChange={(value) => {
                  if (value !== null) updateDefaults({ defaultDailyHour: Number(value) });
                }}
              >
                <SelectTrigger aria-label={gt`Default daily reset time`} className="w-32">
                  <SelectValue>
                    {() => `${String(config.defaultDailyHour).padStart(2, "0")}:00`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup
                  alignItemWithTrigger={false}
                  className="max-h-[min(12rem,var(--available-height))]"
                >
                  {Array.from({ length: 24 }, (_, hour) => hour).map((hour) => (
                    <SelectItem key={hour} value={String(hour)}>
                      {`${String(hour).padStart(2, "0")}:00`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            title={gt`Default idle timeout`}
            description={gt`Hours without a new message before a thread starts a fresh context.`}
            control={
              <Select
                value={String(config.defaultIdleHours)}
                onValueChange={(value) => {
                  if (value !== null) updateDefaults({ defaultIdleHours: Number(value) });
                }}
              >
                <SelectTrigger aria-label={gt`Default idle timeout`} className="w-32">
                  <SelectValue>
                    {() => gt`${{ hours: String(config.defaultIdleHours) }} hours`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup
                  alignItemWithTrigger={false}
                  className="max-h-[min(12rem,var(--available-height))]"
                >
                  {[2, 4, 6, 8, 12, 24, 48, 72].map((hours) => (
                    <SelectItem key={hours} value={String(hours)}>
                      {gt`${{ hours: String(hours) }} hours`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          {entries.length === 0 ? (
            <SettingsRow
              title={gt`No threads yet`}
              description={gt`Open a thread and use the timer button in its composer to turn auto-reset on.`}
            />
          ) : (
            entries.map(([key, rule]) => (
              <SettingsRow
                key={key}
                title={titleByKey.get(key) ?? rule.threadTitle ?? threadIdFromKey(key)}
                status={
                  <Badge size="sm" variant="outline">
                    {threadAutoResetModeLabel(gt, rule)}
                  </Badge>
                }
                control={
                  <Button
                    size="xs"
                    type="button"
                    variant="outline"
                    onClick={() => setThreadAutoResetRule(key, null)}
                  >
                    {gt`Remove`}
                  </Button>
                }
              />
            ))
          )}
        </>
      ) : null}
    </SettingsSection>
  );
}

function HubProfileSyncSettings() {
  const gt = useGT();
  const environments = useEnvironments().environments;
  const writeSets = useSettingsWriteSets(environments);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "hub profile sync",
  });
  const [state, setState] = useState<HubProfileSyncState>(() => readHubProfileSyncState());
  const [remote, setRemote] = useState<{ revision: number; updatedAt: string } | null>(null);
  const [busy, setBusy] = useState<"push" | "pull" | "all" | null>(null);

  const readRemote = async (): Promise<void> => {
    const response = await fetchHubProfile();
    setRemote(
      response.exists && response.profile !== null
        ? { revision: response.profile.revision, updatedAt: response.profile.updatedAt }
        : null,
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Hub's profile revision is server state this panel only reads
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void fetchHubProfile()
        .then((response) => {
          if (cancelled) return;
          setRemote(
            response.exists && response.profile !== null
              ? { revision: response.profile.revision, updatedAt: response.profile.updatedAt }
              : null,
          );
          setState(readHubProfileSyncState());
        })
        .catch(() => {
          if (!cancelled) setRemote(null);
        });
    };
    load();
    const onUpdated = (event: Event) => {
      if (cancelled) return;
      // A push or a pull sends the profile it saved, so the remote revision needs no round trip.
      const detail: unknown = event instanceof CustomEvent ? event.detail : null;
      setState(readHubProfileSyncState());
      if (
        isRecord(detail) &&
        typeof detail["revision"] === "number" &&
        typeof detail["updatedAt"] === "string"
      ) {
        setRemote({ revision: detail["revision"], updatedAt: detail["updatedAt"] });
        return;
      }
      load();
    };
    window.addEventListener(HUB_PROFILE_UPDATED_EVENT, onUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener(HUB_PROFILE_UPDATED_EVENT, onUpdated);
    };
  }, []);

  const push = async () => {
    if (appAtomRegistry.get(primaryServerConfigAtom) === null) {
      toastManager.add({
        type: "warning",
        title: gt`This machine's settings are still loading`,
        description: gt`Try pushing again in a moment.`,
      });
      return;
    }
    setBusy("push");
    return (async () => {
      try {
        const shared = extractSharedServerSettings(appAtomRegistry.get(primaryServerSettingsAtom));
        const response = await putHubProfileWithConflictRetry({
          clientSettings: extractSharedClientSettings({ ...getClientSettings() }),
          theme: { ...readLocalThemeState() },
          sharedServerSettings: Object.keys(shared).length === 0 ? null : shared,
          ...(remote === null ? {} : { expectedRevision: remote.revision }),
        });
        const profile = response.profile;
        const revision = profile?.revision ?? remote?.revision ?? 0;
        const next = { autoSync: readHubProfileSyncState().autoSync, lastSyncedRevision: revision };
        writeHubProfileSyncState(next);
        setState(next);
        if (profile === null) await readRemote();
        else setRemote({ revision: profile.revision, updatedAt: profile.updatedAt });
        emitHubProfileUpdated(profile);
        toastManager.add({
          type: "success",
          title: gt`Profile pushed to the Hub`,
          description: gt`Client settings, theme, and shared server settings are saved.`,
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: gt`Could not push the profile`,
          description: errorText(error),
        });
      }
    })().finally(() => setBusy(null));
  };

  const pull = async () => {
    setBusy("pull");
    return (async () => {
      try {
        const response = await fetchHubProfile();
        const profile = response.profile;
        if (!response.exists || profile === null) {
          toastManager.add({
            type: "warning",
            title: gt`The Hub has no profile yet`,
            description: gt`Push this browser's settings first to create it.`,
          });
          return;
        }
        if (profile.clientSettings !== null) {
          const patch = changedClientSettingsPatch(profile.clientSettings, {
            ...getClientSettings(),
          });
          if (Object.keys(patch).length > 0) {
            await persistClientSettingsPatch(patch as ClientSettingsPatch);
          }
        }
        applyLocalThemeState(profile.theme);
        const next = {
          autoSync: readHubProfileSyncState().autoSync,
          lastSyncedRevision: profile.revision,
        };
        writeHubProfileSyncState(next);
        setState(next);
        setRemote({ revision: profile.revision, updatedAt: profile.updatedAt });
        emitHubProfileUpdated(profile);
        toastManager.add({
          type: "success",
          title: gt`Profile pulled from the Hub`,
          description: gt`This browser now uses the shared settings and theme.`,
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: gt`Could not pull the profile`,
          description: errorText(error),
        });
      }
    })().finally(() => setBusy(null));
  };

  const syncSharedToAll = async () => {
    setBusy("all");
    return (async () => {
      try {
        const response = await fetchHubProfile();
        const shared = response.profile?.sharedServerSettings ?? null;
        if (shared === null || Object.keys(shared).length === 0) {
          toastManager.add({
            type: "warning",
            title: gt`The Hub has no shared server settings`,
            description: gt`Push a profile from a machine that has some first.`,
          });
          return;
        }
        let updated = 0;
        let skipped = 0;
        for (const environment of environments) {
          const targetSettings = environment.serverConfig?.settings ?? null;
          if (environment.connection.phase !== "connected" || targetSettings === null) {
            skipped += 1;
            continue;
          }
          // Only the keys this machine does not already hold: a filtered key that matches must not
          // ask for scopes the change never needs.
          const patch = onlyChangedSharedSettings(
            filterHubServerPatchForEnvironment(shared, targetSettings),
            targetSettings,
          );
          if (Object.keys(patch).length === 0) {
            skipped += 1;
            continue;
          }
          const writable = filterPatchByHeldScopes(patch, environment.environmentId, writeSets);
          if (Object.keys(writable).length === 0) {
            skipped += 1;
            continue;
          }
          const result = await updateSettings({
            environmentId: environment.environmentId,
            input: { patch: writable as ServerSettingsPatch },
          });
          if (result._tag === "Success") updated += 1;
          else skipped += 1;
        }
        toastManager.add({
          type: updated === 0 ? "warning" : "success",
          title: gt`Shared settings synced`,
          description: gt`${{ updated: String(updated) }} machines updated, ${{ skipped: String(skipped) }} skipped.`,
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: gt`Could not sync the shared settings`,
          description: errorText(error),
        });
      }
    })().finally(() => setBusy(null));
  };

  const savedAt = remote === null ? null : new Date(remote.updatedAt).toLocaleString();
  const status =
    remote === null || savedAt === null
      ? gt`No profile on the Hub yet.`
      : gt`Revision ${{ revision: String(remote.revision) }}, saved ${{ savedAt }}`;

  return (
    <SettingsSection title={gt`Hub profile sync`}>
      <SettingsRow
        title={gt`Automatic sync`}
        description={gt`Keep this browser's settings and theme on the Hub, and apply the Hub's profile when it is newer.`}
        control={
          <Checkbox
            aria-label={gt`Sync this browser with the Hub automatically`}
            checked={state.autoSync}
            onCheckedChange={(checked) => {
              const next = { ...state, autoSync: checked === true };
              writeHubProfileSyncState(next);
              setState(next);
              emitHubProfileUpdated();
            }}
          />
        }
      />
      <SettingsRow
        title={gt`Shared profile`}
        description={status}
        status={
          state.lastSyncedRevision === 0
            ? null
            : gt`This browser last applied revision ${{ revision: String(state.lastSyncedRevision) }}.`
        }
      />
      <SettingsRow
        title={gt`Profile actions`}
        description={gt`Push this browser's profile, pull the Hub's, or copy the Hub's shared server settings to every connected machine.`}
      >
        <div className="flex flex-wrap gap-2 pb-3">
          <Button size="xs" disabled={busy !== null} type="button" onClick={() => void push()}>
            {busy === "push" ? gt`Pushing…` : gt`Push this browser to the Hub`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== null}
            type="button"
            onClick={() => void pull()}
          >
            {busy === "pull" ? gt`Pulling…` : gt`Pull the Hub into this browser`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== null}
            type="button"
            onClick={() => void syncSharedToAll()}
          >
            {busy === "all" ? gt`Syncing…` : gt`Sync shared server settings to all machines`}
          </Button>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

const permissionLabel = (gt: ReturnType<typeof useGT>, mode: SshPermissionMode): string =>
  mode === "read-only"
    ? gt`Read-only`
    : mode === "full"
      ? gt`Full access`
      : gt`Standard, blocks dangerous commands`;

const permissionBadgeVariant = (mode: SshPermissionMode) =>
  mode === "read-only" ? "info" : mode === "full" ? "warning" : "secondary";

/** The fields a saved broker config implies, with the first-run defaults filled in. */
const resolvedBrokerFields = (view: SshBrokerConfigView) => {
  const brokerUrl = view.brokerUrl === "" ? DEFAULT_SSH_BROKER_URL : view.brokerUrl;
  // The Hub proxies MCP calls itself, so the endpoint no longer follows the broker address.
  const defaultEndpoint = defaultHubSshMcpEndpoint();
  const mcpEndpoint = view.mcpEndpoint === "" ? defaultEndpoint : view.mcpEndpoint;
  return { brokerUrl, mcpEndpoint };
};

const detectFailureTitle = (
  gt: ReturnType<typeof useGT>,
  reason: SshBrokerDetectReason | undefined,
): string =>
  reason === "broker-unreachable"
    ? gt`t3-ssh-broker did not answer`
    : reason === "token-not-readable"
      ? gt`Found t3-ssh-broker, but not its admin token`
      : reason === "not-found"
        ? gt`No local t3-ssh-broker found`
        : gt`Could not detect a local SSH broker`;

const detectFailureHint = (
  gt: ReturnType<typeof useGT>,
  reason: SshBrokerDetectReason | undefined,
  error: string | undefined,
): string =>
  reason === "broker-unreachable"
    ? gt`Check that it runs at this address, then detect again.`
    : reason === "token-not-readable"
      ? gt`Run ${{ command: "t3-ssh-broker --print-tokens" }} and paste the admin token here.`
      : reason === "not-found"
        ? gt`Run ${{ command: "t3-ssh-broker" }} on this machine, then detect again.`
        : (error ?? gt`Paste the broker's admin token and save the configuration.`);

/** Why the Hub cannot hand out an MCP token, in this panel's words. */
const provisionReasonText = (
  gt: ReturnType<typeof useGT>,
  reason: SshMcpProvisionUnavailableReason,
): string =>
  reason === "disabled"
    ? gt`The SSH broker is off.`
    : reason === "not-configured"
      ? gt`Configure the broker first.`
      : reason === "no-hosts"
        ? gt`No SSH hosts yet. Add one and every machine receives the token.`
        : gt`The broker has no MCP token yet.`;

/** The last connection probe for one saved host, shown inline on its row. */
type HostTestState =
  | { readonly status: "testing" }
  | { readonly status: "ok"; readonly latencyMs: number; readonly banner?: string }
  | { readonly status: "error"; readonly error: string };

/**
 * Whether `start`'s jump chain already passes through `targetId`. Offering it as a jump host
 * would close a loop (A jumps through B, B jumps through A), which the broker cannot open.
 */
const jumpChainReaches = (
  start: SshHostSummary,
  targetId: string,
  all: ReadonlyArray<SshHostSummary>,
): boolean => {
  const seen = new Set<string>();
  let current: SshHostSummary | undefined = start;
  while (current !== undefined) {
    if (seen.has(current.id)) return false;
    seen.add(current.id);
    const jumpHostId: string | undefined = current.jumpHostId;
    if (jumpHostId === undefined || jumpHostId === "") return false;
    if (jumpHostId === targetId) return true;
    current = all.find((candidate) => candidate.id === jumpHostId);
  }
  return false;
};

export function MachineSyncRow({
  machines,
  primaryId,
  writable,
  provision,
  enabled,
  busy,
  onSync,
}: {
  machines: Parameters<typeof summarizeSshMcpSync>[0]["machines"];
  primaryId: string | null;
  writable: ReadonlySet<string>;
  provision: ReturnType<typeof sshMcpSummary> | null;
  enabled: boolean;
  busy: string | null;
  onSync: () => void;
}) {
  const gt = useGT();
  const snapshot = useSyncExternalStore(subscribeSshMcpBookmarks, readSshMcpBookmarkSnapshot);
  const targetUrl = provision ? resolveEffectiveSshMcpEndpoint(provision.mcpEndpoint) : "";
  const pageOnly = hasPageOnlySshMcpBookmarks();
  const { synced, pending, skipped } = summarizeSshMcpSync({
    machines,
    primaryId,
    writable,
    targetUrl,
    serverName: provision?.serverName ?? HUB_SSH_MCP_SERVER_NAME,
    tokenFingerprint: provision?.available ? provision.tokenFingerprint : null,
    bookmarks: parseSshMcpBookmarks(snapshot),
  });
  const description =
    provision === null
      ? gt`Checking the Hub's MCP token…`
      : provision.available
        ? isLoopbackUrl(targetUrl)
          ? pageOnly
            ? gt`This endpoint is a loopback address, so only this machine can use it. This browser has confirmed the current token for ${{ synced: String(synced) }} of ${{ total: String(machines.length) }} machines for this page only. This does not mean SSH is online or the handshake succeeded.`
            : gt`This endpoint is a loopback address, so only this machine can use it. This browser has confirmed the current token for ${{ synced: String(synced) }} of ${{ total: String(machines.length) }} machines. This does not mean SSH is online or the handshake succeeded.`
          : pageOnly
            ? gt`This browser has confirmed the current token for ${{ synced: String(synced) }} of ${{ total: String(machines.length) }} machines for this page only. This does not mean SSH is online or the handshake succeeded.`
            : gt`This browser has confirmed the current token for ${{ synced: String(synced) }} of ${{ total: String(machines.length) }} machines. This does not mean SSH is online or the handshake succeeded.`
        : provisionReasonText(gt, provision.reason);
  return (
    <SettingsRow
      title={gt`Machine sync`}
      description={description}
      status={
        provision?.available ? (
          <span className="flex min-h-4 flex-wrap gap-x-2">
            {pending > 0 ? (
              <span>{gt`${{ pending: String(pending) }} machines need a sync.`}</span>
            ) : null}
            {skipped > 0 ? (
              <span>{gt`${{ skipped: String(skipped) }} machines are not eligible for sync right now.`}</span>
            ) : null}
          </span>
        ) : null
      }
    >
      <div className="flex flex-wrap items-center gap-2 pb-3">
        <Button
          size="xs"
          type="button"
          variant="outline"
          disabled={busy !== null || !enabled}
          onClick={onSync}
        >
          <RefreshCwIcon className="size-3" />
          {busy === "mcp-sync" ? gt`Syncing…` : gt`Sync to all connected machines`}
        </Button>
      </div>
    </SettingsRow>
  );
}

function SshBrokerSettings() {
  const gt = useGT();
  const idPrefix = useId();
  const environments = useEnvironments().environments;
  const primaryEnvironmentId = usePrimaryEnvironment()?.environmentId ?? null;
  const writeSets = useSettingsWriteSets(environments);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "hub ssh mcp sync",
  });
  const [config, setConfig] = useState<SshBrokerConfigView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [brokerUrl, setBrokerUrl] = useState(DEFAULT_SSH_BROKER_URL);
  const adminTokenInput = useRef<HTMLInputElement>(null);
  const [mcpEndpoint, setMcpEndpoint] = useState(() => defaultHubSshMcpEndpoint());
  const [health, setHealth] = useState<SshBrokerHealth | null>(null);
  const [hosts, setHosts] = useState<ReadonlyArray<SshHostSummary>>([]);
  const [provision, setProvision] = useState<ReturnType<typeof sshMcpSummary> | null>(null);
  const provisionRequest = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [hostTestStates, setHostTestStates] = useState<Readonly<Record<string, HostTestState>>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const mountedRef = useRef(true);
  // A reload already fetched the list; its own event must not fetch it a second time.
  const skipNextHostsEventRef = useRef(false);
  const [dialog, setDialog] = useState<
    { readonly mode: "create" } | { readonly mode: "edit"; readonly host: SshHostSummary } | null
  >(null);

  const builtinMode = config === null || config.mode !== "external";
  const autoProvisionMcp = config?.autoProvisionMcp === true;
  const modeLabel = builtinMode ? gt`Built-in (recommended)` : gt`External t3-ssh-broker`;
  const effectiveEndpoint = resolveEffectiveSshMcpEndpoint(mcpEndpoint);
  const brokerReady = config !== null && config.enabled && (builtinMode || config.hasAdminToken);

  const refreshProvision = useStableCallback(async () => {
    if (!mountedRef.current) return;
    provisionRequest.current?.abort();
    const controller = new AbortController();
    provisionRequest.current = controller;
    try {
      const response = await fetchSshMcpProvision(controller.signal);
      if (controller.signal.aborted) return;
      setProvision(sshMcpSummary(response));
      return response;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the broker config, host list and token live on the Hub, not in a client atom
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const load = async () => {
      try {
        const [nextConfig, nextHosts] = await Promise.all([fetchSshBrokerConfig(), listSshHosts()]);
        if (cancelled) return;
        const fields = resolvedBrokerFields(nextConfig);
        setConfig(nextConfig);
        setEnabled(nextConfig.enabled);
        setBrokerUrl(fields.brokerUrl);
        setMcpEndpoint(fields.mcpEndpoint);
        setHosts(nextHosts.hosts);
        // A built-in broker answers health itself, so ask whenever the broker is on. A disabled
        // broker still answers provision, with the reason it has no token to hand out.
        const [nextHealth] = await Promise.all([
          nextConfig.enabled ? fetchSshBrokerHealth() : Promise.resolve(null),
          refreshProvision().catch(() => undefined),
        ]);
        if (cancelled) return;
        if (nextHealth !== null) setHealth(nextHealth);
      } catch {
        if (!cancelled) setConfig(null);
      }
    };
    void load();
    const onHostsUpdated = () => {
      // `no-hosts` becomes a real token as soon as the first host exists.
      void refreshProvision().catch(() => undefined);
      if (skipNextHostsEventRef.current) {
        skipNextHostsEventRef.current = false;
        return;
      }
      void listSshHosts()
        .then((next) => {
          if (!cancelled) setHosts(next.hosts);
        })
        .catch(() => undefined);
    };
    window.addEventListener(SSH_HOSTS_UPDATED_EVENT, onHostsUpdated);
    return () => {
      mountedRef.current = false;
      provisionRequest.current?.abort();
      cancelled = true;
      window.removeEventListener(SSH_HOSTS_UPDATED_EVENT, onHostsUpdated);
    };
  }, [refreshProvision]);

  const reloadHosts = async () => {
    try {
      const next = await listSshHosts();
      setHosts(next.hosts);
    } catch {
      setHosts([]);
    }
    skipNextHostsEventRef.current = true;
    emitSshHostsUpdated();
  };

  const refreshHealth = async (): Promise<void> => {
    setHealth(await fetchSshBrokerHealth());
  };

  const checkHealth = async (): Promise<void> => {
    setBusy("health");
    await refreshHealth().finally(() => setBusy(null));
  };

  const adoptConfig = (saved: SshBrokerConfigView, nextHealth?: SshBrokerHealth): void => {
    const fields = resolvedBrokerFields(saved);
    setConfig(saved);
    setEnabled(saved.enabled);
    setBrokerUrl(fields.brokerUrl);
    setMcpEndpoint(fields.mcpEndpoint);
    if (nextHealth !== undefined) setHealth(nextHealth);
  };

  const saveConfig = async (): Promise<boolean> => {
    setBusy("save");
    return (async () => {
      try {
        const adminToken = adminTokenInput.current?.value ?? "";
        const enablesWithNewToken = config?.hasAdminToken !== true && adminToken.trim() !== "";
        // The built-in broker always answers through this Hub, and the default endpoint is derived
        // from whatever origin serves the page. Saving either would bake this browser's origin into
        // the Hub's config, so the Hub keeps resolving them itself.
        const trimmedEndpoint = mcpEndpoint.trim();
        const keepsDynamicEndpoint = builtinMode || trimmedEndpoint === defaultHubSshMcpEndpoint();
        const saved = await saveSshBrokerConfig({
          mode: builtinMode ? "builtin" : "external",
          enabled: enablesWithNewToken ? true : enabled,
          brokerUrl,
          mcpEndpoint: keepsDynamicEndpoint ? "" : trimmedEndpoint,
          autoProvisionMcp,
          ...(adminToken === "" ? {} : { adminToken }),
        });
        adoptConfig(saved);
        if (adminTokenInput.current) adminTokenInput.current.value = "";
        emitSshBrokerConfigUpdated();
        toastManager.add({
          type: "success",
          title: gt`SSH broker configuration saved`,
        });
        await refreshHealth();
        if (saved.enabled) await reloadHosts();
        else setHosts([]);
        // A disabled broker answers provision too, so the panel never keeps a stale token or spinner.
        await refreshProvision();
        return true;
      } catch (error) {
        toastManager.add({
          type: "error",
          title: gt`Could not save the SSH broker configuration`,
          description: errorText(error),
        });
        return false;
      }
    })().finally(() => setBusy(null));
  };

  const saveAutoProvision = async (next: boolean): Promise<void> => {
    setBusy("auto-provision");
    try {
      const saved = await saveSshBrokerConfig({ autoProvisionMcp: next });
      adoptConfig(saved);
      emitSshBrokerConfigUpdated();
      toastManager.add({
        type: "success",
        title: next ? gt`Automatic MCP registration is on` : gt`Automatic MCP registration is off`,
      });
      if (next) await refreshProvision();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not change the automatic MCP registration`,
        description: errorText(error),
      });
    }
    setBusy(null);
  };

  const changeMode = async (next: SshBrokerMode): Promise<void> => {
    setBusy("mode");
    try {
      // The built-in broker is what a fresh install runs, so choosing it starts the broker.
      const saved = await saveSshBrokerConfig({
        mode: next,
        ...(next === "builtin" ? { enabled: true } : {}),
      });
      adoptConfig(saved);
      emitSshBrokerConfigUpdated();
      setAdvancedOpen(true);
      await refreshHealth();
      if (saved.enabled) await reloadHosts();
      // A disabled broker answers provision too, so the panel never keeps a stale token or spinner.
      await refreshProvision();
      toastManager.add({
        type: "success",
        title:
          next === "builtin"
            ? gt`The Hub runs the SSH broker itself now`
            : gt`The Hub uses a separate SSH broker now`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not change the SSH broker mode`,
        description: errorText(error),
      });
    }
    setBusy(null);
  };

  const rotateToken = async (): Promise<void> => {
    const confirmed = await requestConfirmDialog(
      gt`Reset the SSH MCP token? Every machine needs the new token before its SSH tools work again.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    setBusy("rotate");
    try {
      await rotateSshMcpToken();
      emitSshBrokerConfigUpdated();
      toastManager.add({
        type: "success",
        title: gt`SSH MCP token reset`,
        description: autoProvisionMcp
          ? gt`Every connected machine receives the new token automatically.`
          : gt`Sync to all connected machines to give them the new token.`,
      });
      await refreshProvision();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not reset the SSH MCP token`,
        description: errorText(error),
      });
    }
    setBusy(null);
  };

  const syncMcpToAll = async (): Promise<void> => {
    setBusy("mcp-sync");
    return (async () => {
      try {
        const current = await refreshProvision();
        if (!current) return;
        const provisionSignal = provisionRequest.current?.signal;
        if (!current.available) {
          toastManager.add({
            type: "warning",
            title: gt`The Hub has no MCP token to hand out`,
            description: provisionReasonText(gt, current.reason),
          });
          return;
        }
        const targetUrl = resolveEffectiveSshMcpEndpoint(current.mcpEndpoint);
        const targets = environments.filter(
          (machine) =>
            machine.connection.phase === "connected" &&
            machine.serverConfig?.settings &&
            writeSets.providers.has(machine.environmentId) &&
            (!isLoopbackUrl(targetUrl) || machine.environmentId === primaryEnvironmentId) &&
            machine.serverConfig.settings.mcpServers[HUB_SSH_MCP_SERVER_NAME]?.transport.type !==
              "stdio",
        );
        if (!targets.length) {
          toastManager.add({
            type: "warning",
            title: gt`No connected machines can receive this token.`,
          });
          return;
        }
        const names = targets.map((machine) => machine.label).join(", ");
        if (
          !(await requestConfirmDialog(
            gt`Update the SSH MCP token on these machines? ${{ names }}`,
          )) ||
          !mountedRef.current
        )
          return;
        if (!provisionSignal || provisionSignal.aborted) {
          toastManager.add({
            type: "warning",
            title: gt`The SSH MCP token changed while confirming. Try again.`,
          });
          return;
        }
        // A loopback endpoint only answers on the Hub machine; writing it into a remote machine's
        // settings would leave that machine with an MCP server it can never reach.
        const loopbackEndpoint = isLoopbackUrl(targetUrl);
        const signal = provisionSignal;
        const syncState = readSshMcpSyncState();
        let synced = 0;
        let skipped = 0;
        let failed = 0;
        let loopbackSkipped = 0;
        for (const environment of environments) {
          const environmentId = environment.environmentId;
          if (loopbackEndpoint && environmentId !== primaryEnvironmentId) {
            loopbackSkipped += 1;
            continue;
          }
          const targetSettings = environment.serverConfig?.settings ?? null;
          if (!mountedRef.current || signal?.aborted) return;
          if (!targets.includes(environment) || targetSettings === null) {
            skipped += 1;
            continue;
          }
          const plan = planSshMcpProvisionPatch({
            targetSettings,
            serverName: current.serverName,
            targetUrl,
            mcpToken: current.mcpToken,
            tokenFingerprint: current.tokenFingerprint,
            lastSynced: syncState[environmentId],
            force: true,
          });
          if (plan.action !== "create" && plan.action !== "update") {
            skipped += 1;
            continue;
          }
          const writable = filterPatchByHeldScopes(
            plan.patch as Readonly<Record<string, unknown>>,
            environmentId,
            writeSets,
          );
          if (Object.keys(writable).length === 0) {
            skipped += 1;
            continue;
          }
          let result: Awaited<ReturnType<typeof updateSettings>>;
          try {
            result = await updateSettings(
              {
                environmentId,
                input: { patch: writable as ServerSettingsPatch },
              },
              signal ? { signal } : undefined,
            );
          } catch {
            failed += 1;
            continue;
          }
          if (!mountedRef.current || signal?.aborted) return;
          if (result._tag === "Success" && sshMcpProvisionApplied(result.value, plan)) {
            writeSshMcpSyncBookmark(environmentId, {
              url: targetUrl,
              tokenFingerprint: current.tokenFingerprint,
            });
            syncState[environmentId] = {
              url: targetUrl,
              tokenFingerprint: current.tokenFingerprint,
            };
            synced += 1;
          } else {
            failed += 1;
          }
        }
        toastManager.add({
          type: failed > 0 ? "error" : synced === 0 ? "warning" : "success",
          title: failed > 0 ? gt`Could not sync the SSH MCP server` : gt`SSH MCP synced`,
          description:
            failed > 0
              ? gt`${{ synced: String(synced) }} updated, ${{ skipped: String(skipped + loopbackSkipped) }} skipped, ${{ failed: String(failed) }} failed.`
              : loopbackSkipped === 0
                ? gt`${{ synced: String(synced) }} machines updated, ${{ skipped: String(skipped) }} skipped.`
                : gt`${{ synced: String(synced) }} machines updated, ${{ skipped: String(skipped) }} skipped. ${{ loopback: String(loopbackSkipped) }} remote machines keep their settings: this endpoint only answers from this Hub.`,
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: gt`Could not sync the SSH MCP server`,
          description: errorText(error),
        });
      }
    })().finally(() => setBusy(null));
  };

  const autoDetect = async (): Promise<void> => {
    setBusy("detect");
    return (async () => {
      try {
        const result = await detectLocalSshBroker({
          brokerUrl: brokerUrl.trim() === "" ? DEFAULT_SSH_BROKER_URL : brokerUrl.trim(),
          mcpEndpoint: mcpEndpoint.trim(),
        });
        if (result.detected && result.config !== undefined) {
          adoptConfig(result.config, result.health);
          emitSshBrokerConfigUpdated();
          await reloadHosts();
          await refreshProvision();
          toastManager.add({
            type: "success",
            title: gt`Local SSH broker found`,
            description: gt`The Hub saved its admin token. Agents can use these hosts now.`,
          });
          return;
        }
        toastManager.add({
          type: "warning",
          title: detectFailureTitle(gt, result.reason),
          description: detectFailureHint(gt, result.reason, result.error),
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: gt`Could not detect a local SSH broker`,
          description: errorText(error),
        });
      }
    })().finally(() => setBusy(null));
  };

  const toggleBroker = async (next: boolean): Promise<void> => {
    if (!builtinMode && config?.hasAdminToken !== true) {
      // Nothing saved yet: open the form, and let a saved token decide whether it is on.
      setEnabled(next);
      if (next) setAdvancedOpen(true);
      return;
    }
    setBusy("toggle");
    setEnabled(next);
    // The built-in broker needs no token, so the switch is a save of its own. Turning it on
    // reloads the host list inside the save; turning it off clears the list here.
    try {
      // Only the switch changed, so send just that: a full save would carry this page's origin.
      const saved = await saveSshBrokerConfig({ enabled: next });
      adoptConfig(saved);
      emitSshBrokerConfigUpdated();
      await refreshHealth();
      await refreshProvision();
      if (saved.enabled) await reloadHosts();
      else setHosts([]);
    } catch (error) {
      setEnabled(config?.enabled === true);
      toastManager.add({
        type: "error",
        title: gt`Could not change the SSH broker state`,
        description: errorText(error),
      });
    }
    setBusy(null);
  };

  const setHostTestState = (id: string, next: HostTestState): void =>
    setHostTestStates((current) => ({ ...current, [id]: next }));

  /** A deleted or re-saved host starts blank; the old probe no longer describes it. */
  const clearHostTestState = (id: string): void =>
    setHostTestStates((current) => {
      if (!Object.hasOwn(current, id)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });

  /** One probe that also records the row badge; the bulk run counts its result. */
  const probeHost = async (host: SshHostSummary): Promise<SshConnectionTestResult> => {
    setHostTestState(host.id, { status: "testing" });
    try {
      const result = await testSshHost(host.id);
      setHostTestState(
        host.id,
        result.ok
          ? {
              status: "ok",
              latencyMs: result.latencyMs,
              ...(result.banner === undefined ? {} : { banner: result.banner }),
            }
          : { status: "error", error: result.error ?? gt`The connection test failed.` },
      );
      return result;
    } catch (error) {
      const message = errorText(error);
      setHostTestState(host.id, { status: "error", error: message });
      return { ok: false, latencyMs: 0, error: message };
    }
  };

  const testHost = async (host: SshHostSummary) => {
    setBusy(host.id);
    return (async () => {
      const result = await probeHost(host);
      if (result.ok) {
        toastManager.add({
          type: "success",
          title: gt`Connected to ${{ host: host.label }}`,
          description:
            result.banner === undefined
              ? gt`The test finished in ${{ latency: String(result.latencyMs) }} ms.`
              : gt`${{ banner: result.banner }}, ${{ latency: String(result.latencyMs) }} ms`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Could not reach ${{ host: host.label }}`,
          description: result.error ?? gt`The connection test failed.`,
        });
      }
    })().finally(() => setBusy(null));
  };

  /** Four at a time: enough to finish a list quickly without opening every session at once. */
  const testAllHosts = async (): Promise<void> => {
    const queue = [...hosts];
    const total = queue.length;
    let connected = 0;
    let failed = 0;
    setBusy("test-all");
    for (const host of queue) setHostTestState(host.id, { status: "testing" });
    const worker = async (): Promise<void> => {
      for (
        let host = queue.shift();
        host !== undefined && mountedRef.current;
        host = queue.shift()
      ) {
        if ((await probeHost(host)).ok) connected += 1;
        else failed += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, total) }, worker)).finally(() => {
      if (mountedRef.current) setBusy(null);
    });
    // The panel closed mid-run: its queue and its toast are no longer wanted.
    if (!mountedRef.current) return;
    toastManager.add({
      type: failed === 0 ? "success" : "warning",
      title: gt`Tested ${{ count: String(total) }} hosts`,
      description: gt`${{ connected: String(connected) }} connected, ${{ failed: String(failed) }} failed.`,
    });
  };

  const removeHost = async (host: SshHostSummary) => {
    const confirmed = await requestConfirmDialog(
      gt`Delete the SSH host ${{ host: host.label }}? Agents lose access to ${{ alias: aliasOf(host.id) }}.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    try {
      await deleteSshHost(host.id);
      clearHostTestState(host.id);
      await reloadHosts();
      toastManager.add({ type: "success", title: gt`SSH host deleted` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete the SSH host`,
        description: errorText(error),
      });
    }
  };

  const copyMcpEndpoint = async () => {
    try {
      await navigator.clipboard.writeText(effectiveEndpoint);
      toastManager.add({
        type: "success",
        title: gt`MCP endpoint copied`,
        description: gt`Agents on every machine use this URL with the t3-ssh server the Hub registers.`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not copy the MCP endpoint`,
        description: errorText(error),
      });
    }
  };

  const healthBadge =
    health === null ? null : health.ok ? (
      <Badge variant="success">{gt`Online`}</Badge>
    ) : health.configured ? (
      <Badge variant="error">{gt`Offline`}</Badge>
    ) : (
      <Badge variant="outline">{gt`Not configured`}</Badge>
    );

  const healthDetail =
    health === null
      ? gt`Not checked yet.`
      : health.ok
        ? gt`Broker ${{ version: health.version ?? "unknown" }} serving ${{ count: String(health.hostCount ?? 0) }} hosts.`
        : (health.error ?? gt`The broker did not answer.`);

  const editingHostId = dialog?.mode === "edit" ? dialog.host.id : null;
  const editingJumpHostId = dialog?.mode === "edit" ? dialog.host.jumpHostId : undefined;
  const jumpTargets =
    editingHostId === null
      ? hosts
      : hosts.filter(
          (candidate) =>
            candidate.id !== editingHostId &&
            // The current jump host stays visible so the user can see, and change, a saved loop.
            (candidate.id === editingJumpHostId ||
              !jumpChainReaches(candidate, editingHostId, hosts)),
        );

  return (
    <SettingsSection
      title={gt`SSH hosts`}
      description={gt`Hosts the Hub's SSH broker opens for agents. A prompt can reference one as @ssh:alias.`}
      headerAction={
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            type="button"
            variant="outline"
            disabled={hosts.length === 0 || !brokerReady || busy !== null}
            onClick={() => void testAllHosts()}
          >
            <RadarIcon className="size-3" />
            {busy === "test-all" ? gt`Testing…` : gt`Test all`}
          </Button>
          {brokerReady ? (
            <Button
              size="xs"
              type="button"
              variant="outline"
              disabled={busy !== null}
              onClick={() => setDialog({ mode: "create" })}
            >
              <PlusIcon className="size-3" />
              {gt`Add host`}
            </Button>
          ) : (
            <SharedTooltipTrigger
              label={gt`Connect the SSH broker below before adding hosts.`}
              render={
                <span className="inline-flex">
                  <Button size="xs" type="button" variant="outline" disabled>
                    <PlusIcon className="size-3" />
                    {gt`Add host`}
                  </Button>
                </span>
              }
            />
          )}
        </div>
      }
    >
      {builtinMode ? (
        <SettingsRow
          title={gt`Built-in SSH broker`}
          description={
            window.desktopBridge
              ? gt`The primary backend runs the SSH broker. On Windows, install Git for Windows for passwords, passphrases and jump hosts. A WSL backend uses Linux SSH.`
              : gt`The Hub runs the broker itself, so every connected machine reaches it without a separate process or exposed port.`
          }
          status={gt`${{ count: String(hosts.length) }} hosts`}
          control={
            <Badge variant={enabled ? "success" : "outline"}>
              {enabled ? gt`Running` : gt`Stopped`}
            </Badge>
          }
        />
      ) : null}
      <SettingsRow
        title={gt`MCP endpoint`}
        description={
          window.desktopBridge && isLoopbackUrl(effectiveEndpoint)
            ? gt`Only agents on the primary backend can reach this local MCP endpoint.`
            : gt`Agents on any machine call this URL, and the Hub forwards each call to the broker over loopback.`
        }
      >
        <div className="flex flex-wrap items-center gap-2 pb-3">
          <code className="min-w-0 flex-1 truncate rounded-md bg-muted/50 px-2 py-1 font-mono text-xs text-muted-foreground">
            {effectiveEndpoint}
          </code>
          <Button
            size="xs"
            type="button"
            variant="outline"
            disabled={effectiveEndpoint === ""}
            onClick={() => void copyMcpEndpoint()}
          >
            <CopyIcon className="size-3" />
            {gt`Copy`}
          </Button>
        </div>
      </SettingsRow>
      <SettingsRow
        title={gt`Register SSH MCP on every machine`}
        description={gt`Keep a t3-ssh MCP server with the current token on every connected machine, including machines that were already linked and machines you link later.`}
        control={
          <Switch
            aria-label={gt`Register the SSH MCP server on every connected machine`}
            checked={autoProvisionMcp}
            disabled={config === null || busy !== null}
            onCheckedChange={(next) => void saveAutoProvision(Boolean(next))}
          />
        }
      />
      <MachineSyncRow
        machines={environments}
        primaryId={primaryEnvironmentId}
        writable={writeSets.providers}
        provision={provision}
        enabled={enabled}
        busy={busy}
        onSync={() => void syncMcpToAll()}
      />
      <div className="px-3 pt-2 sm:px-4">
        <CollapsibleSectionHeader
          expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          <span className="inline-flex items-center gap-1.5">
            <Settings2Icon className="size-3" />
            {gt`Connection and advanced settings`}
          </span>
        </CollapsibleSectionHeader>
      </div>
      {advancedOpen ? (
        <>
          <SettingsRow
            title={gt`SSH broker mode`}
            description={
              builtinMode
                ? gt`The Hub runs the broker itself, which needs no setup.`
                : gt`The Hub talks to a separate t3-ssh-broker process you run.`
            }
            control={
              <Select
                disabled={busy !== null}
                value={builtinMode ? "builtin" : "external"}
                onValueChange={(value) =>
                  void changeMode(value === "external" ? "external" : "builtin")
                }
              >
                <SelectTrigger aria-label={gt`SSH broker mode`} className="w-56">
                  <SelectValue>{() => modeLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  <SelectItem value="builtin">{gt`Built-in (recommended)`}</SelectItem>
                  <SelectItem value="external">{gt`External t3-ssh-broker`}</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            title={gt`Enable the broker`}
            description={gt`Off makes the MCP endpoint answer 503 and stops the automatic registration. Off leaves every hosted host unavailable.`}
            control={
              <Switch
                aria-label={gt`Enable the SSH broker`}
                checked={enabled}
                disabled={busy !== null}
                onCheckedChange={(next) => void toggleBroker(Boolean(next))}
              />
            }
          />
          {builtinMode ? (
            <SettingsRow
              title={gt`MCP token`}
              description={gt`Resetting replaces the token every machine's t3-ssh server uses. With automatic registration on, each connected machine receives it right away.`}
              control={
                <Button
                  size="xs"
                  type="button"
                  variant="outline"
                  disabled={busy !== null || !enabled}
                  onClick={() => void rotateToken()}
                >
                  <RefreshCwIcon className="size-3" />
                  {busy === "rotate" ? gt`Resetting…` : gt`Reset MCP token`}
                </Button>
              }
            />
          ) : (
            <SettingsRow
              title={gt`Broker connection`}
              description={gt`The Hub reaches a separate t3-ssh-broker over this connection, and that process keeps the SSH passwords and private keys, so neither this browser nor an agent ever holds them. Only loopback or private network addresses are accepted.`}
            >
              <div className="space-y-3 pb-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={idPrefix + "-broker-url"}>{gt`Broker URL`}</Label>
                    <Input
                      id={idPrefix + "-broker-url"}
                      placeholder={DEFAULT_SSH_BROKER_URL}
                      value={brokerUrl}
                      onChange={(event) => {
                        setBrokerUrl(event.target.value);
                      }}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={idPrefix + "-admin-token"}>{gt`Admin token`}</Label>
                    <Input
                      autoComplete="off"
                      id={idPrefix + "-admin-token"}
                      placeholder={
                        config?.hasAdminToken === true
                          ? gt`Saved, leave blank to keep it`
                          : gt`Paste the broker's admin token`
                      }
                      type="password"
                      ref={adminTokenInput}
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-mcp-endpoint"}>{gt`MCP endpoint`}</Label>
                  <div className="flex gap-2">
                    <Input
                      id={idPrefix + "-mcp-endpoint"}
                      placeholder={defaultHubSshMcpEndpoint()}
                      value={mcpEndpoint}
                      onChange={(event) => {
                        setMcpEndpoint(event.target.value);
                      }}
                    />
                    {mcpEndpoint.trim() !== defaultHubSshMcpEndpoint() ? (
                      <Button
                        size="xs"
                        type="button"
                        variant="ghost"
                        onClick={() => setMcpEndpoint(defaultHubSshMcpEndpoint())}
                      >
                        {gt`Use Hub URL`}
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      type="button"
                      variant="outline"
                      disabled={mcpEndpoint === ""}
                      onClick={() => void copyMcpEndpoint()}
                    >
                      <CopyIcon className="size-3" />
                      {gt`Copy`}
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Add this URL and the broker's MCP token in Settings, Tools, MCP Servers on any
                      machine. Requests pass through the Hub to the local broker.
                    </T>
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="xs"
                    type="button"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void autoDetect()}
                  >
                    <RadarIcon className="size-3" />
                    {busy === "detect" ? gt`Detecting…` : gt`Auto-detect local broker`}
                  </Button>
                  <Button
                    size="xs"
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void saveConfig()}
                  >
                    {busy === "save" || busy === "toggle" ? gt`Saving…` : gt`Save configuration`}
                  </Button>
                  <Button
                    size="xs"
                    type="button"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void checkHealth()}
                  >
                    <RefreshCwIcon className="size-3" />
                    {busy === "health" ? gt`Checking…` : gt`Check status`}
                  </Button>
                  {healthBadge}
                  <span className="text-xs text-muted-foreground">{healthDetail}</span>
                </div>
              </div>
            </SettingsRow>
          )}
        </>
      ) : null}
      {hosts.length === 0 ? (
        <SettingsRow
          title={gt`No SSH hosts`}
          description={
            brokerReady
              ? gt`The broker is connected but has no hosts yet. Add one so agents can open a session on another machine.`
              : gt`The broker is not connected yet. Turn it on under Connection and advanced settings, then add a host.`
          }
        />
      ) : (
        hosts.map((host) => {
          const state = hostTestStates[host.id];
          return (
            <div key={host.id} id={`ssh-host-${host.id}`} className={ITEM_ROW_CLASSNAME}>
              <div className={ITEM_ROW_INNER_CLASSNAME}>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex min-h-5 flex-wrap items-center gap-1.5">
                    <h3 className="text-sm font-medium text-foreground">{host.label}</h3>
                    <code className="font-mono text-xs text-muted-foreground">
                      {aliasOf(host.id)}
                    </code>
                    <Badge size="sm" variant={permissionBadgeVariant(host.permissionMode)}>
                      {permissionLabel(gt, host.permissionMode)}
                    </Badge>
                    {host.jumpHostId === undefined ? null : (
                      <Badge size="sm" variant="outline">
                        <T>Jump</T>
                      </Badge>
                    )}
                    {host.hasPassword ? (
                      <Badge size="sm" variant="outline">
                        <T>Password saved</T>
                      </Badge>
                    ) : null}
                    {host.hasPrivateKey ? (
                      <Badge size="sm" variant="outline">
                        <T>Key saved</T>
                      </Badge>
                    ) : null}
                    {state === undefined ? null : state.status === "testing" ? (
                      <Badge size="sm" variant="outline">
                        {gt`Testing…`}
                      </Badge>
                    ) : state.status === "ok" ? (
                      <Badge size="sm" variant="success">
                        {state.banner === undefined
                          ? gt`Connected · ${{ latency: String(state.latencyMs) }} ms`
                          : gt`Connected · ${{ latency: String(state.latencyMs) }} ms · ${{ banner: state.banner }}`}
                      </Badge>
                    ) : (
                      <Badge size="sm" variant="error">
                        {gt`Connection failed`}
                      </Badge>
                    )}
                  </div>
                  <p className="truncate text-xs text-muted-foreground">
                    {host.username + "@" + host.host + ":" + String(host.port)}
                  </p>
                  {host.description === undefined || host.description === "" ? null : (
                    <p className="truncate text-xs text-muted-foreground/80">{host.description}</p>
                  )}
                </div>
                <div className="flex w-full shrink-0 flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
                  <Button
                    size="xs"
                    type="button"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void testHost(host)}
                  >
                    {busy === host.id ? gt`Testing…` : gt`Test`}
                  </Button>
                  <Button
                    size="xs"
                    type="button"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => setDialog({ mode: "edit", host })}
                  >
                    <PencilIcon className="size-3" />
                    {gt`Edit`}
                  </Button>
                  <Button
                    size="xs"
                    type="button"
                    variant="destructive-outline"
                    disabled={busy !== null}
                    onClick={() => void removeHost(host)}
                  >
                    <Trash2Icon className="size-3" />
                    {gt`Delete`}
                  </Button>
                </div>
              </div>
              {state === undefined || state.status !== "error" ? null : (
                <p className="mt-2 break-words text-xs text-destructive">{state.error}</p>
              )}
            </div>
          );
        })
      )}
      {dialog === null ? null : (
        <SshHostDialog
          key={dialog.mode === "edit" ? dialog.host.id : "create"}
          host={dialog.mode === "edit" ? dialog.host : null}
          hosts={jumpTargets}
          open
          onOpenChange={(next) => {
            if (!next) setDialog(null);
          }}
          onSaved={(savedId) => {
            clearHostTestState(savedId);
            void reloadHosts();
          }}
        />
      )}
    </SettingsSection>
  );
}

function SshHostDialog({
  open,
  host,
  hosts,
  onOpenChange,
  onSaved,
}: {
  readonly open: boolean;
  readonly host: SshHostSummary | null;
  readonly hosts: ReadonlyArray<SshHostSummary>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSaved: (hostId: string) => void;
}) {
  const gt = useGT();
  const idPrefix = useId();
  const editing = host !== null;
  const [id, setId] = useState(host?.id ?? "");
  const [label, setLabel] = useState(host?.label ?? "");
  const [hostName, setHostName] = useState(host?.host ?? "");
  const [port, setPort] = useState(String(host?.port ?? 22));
  const [username, setUsername] = useState(host?.username ?? "");
  const [authType, setAuthType] = useState<SshAuthType>(host?.authType ?? "password");
  const passwordInput = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLTextAreaElement>(null);
  const passphraseInput = useRef<HTMLInputElement>(null);
  const [privateKeyPath, setPrivateKeyPath] = useState(host?.privateKeyPath ?? "");
  const [strictHostKeyChecking, setStrictHostKeyChecking] = useState<SshHostKeyPolicy>(
    host?.strictHostKeyChecking ?? "no",
  );
  const [jumpHostId, setJumpHostId] = useState(host?.jumpHostId ?? "");
  const [permissionMode, setPermissionMode] = useState<SshPermissionMode>(
    host?.permissionMode ?? "standard",
  );
  const [defaultCwd, setDefaultCwd] = useState(host?.defaultCwd ?? "");
  const [description, setDescription] = useState(host?.description ?? "");
  const [blockedPatterns, setBlockedPatterns] = useState((host?.blockedPatterns ?? []).join("\n"));
  const [allowedCommands, setAllowedCommands] = useState((host?.allowedCommands ?? []).join(", "));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SshConnectionTestResult | null>(null);
  const [allowSaveAnyway, setAllowSaveAnyway] = useState(false);
  const [aliasEdited, setAliasEdited] = useState(editing);
  const mountedRef = useRef(true);
  // A probe answers for the draft it started on; a later edit makes that answer stale.
  const testSeqRef = useRef(0);
  const [advancedOpen, setAdvancedOpen] = useState(
    host !== null &&
      ((host.defaultCwd ?? "") !== "" ||
        (host.description ?? "") !== "" ||
        (host.privateKeyPath ?? "") !== "" ||
        (host.strictHostKeyChecking ?? "no") !== "no" ||
        (host.blockedPatterns ?? []).length > 0 ||
        (host.allowedCommands ?? []).length > 0),
  );

  // Closing the dialog cancels whatever the last probe or save would have done.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the dialog's DOM node is the external signal that it is gone
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A new host takes its alias from the display name, or the address while the name is empty.
  const suggestAlias = (labelValue: string, hostValue: string): void => {
    if (editing || aliasEdited) return;
    const alias = deriveSshHostAlias(labelValue.trim() === "" ? hostValue : labelValue);
    if (alias !== "") setId(alias);
  };

  const jumpHostOptionLabel = (candidate: SshHostSummary): string =>
    `${candidate.label} (${candidate.id} · ${candidate.username}@${candidate.host})`;
  const selectedJumpHost = hosts.find((candidate) => candidate.id === jumpHostId);
  const jumpHostLabel =
    jumpHostId === ""
      ? gt`None`
      : selectedJumpHost === undefined
        ? gt`Missing host (${{ id: jumpHostId }})`
        : jumpHostOptionLabel(selectedJumpHost);
  const authLabel = authType === "private-key" ? gt`Private key` : gt`Password`;
  const permissionModeLabel =
    permissionMode === "read-only"
      ? gt`Read-only`
      : permissionMode === "full"
        ? gt`Full access`
        : gt`Standard, blocks dangerous commands`;
  const hostKeyPolicyLabel =
    strictHostKeyChecking === "yes"
      ? gt`Strict (require known_hosts)`
      : strictHostKeyChecking === "accept-new"
        ? gt`Trust on first connect`
        : gt`Auto-trust (recommended)`;

  /** Any connection field the user edits invalidates a result from the previous draft. */
  const resetProbe = (): void => {
    testSeqRef.current += 1;
    setTesting(false);
    setTestResult(null);
    setAllowSaveAnyway(false);
  };

  /** Validates the draft and shapes it the way both the test and the save send it. */
  const buildWriteInput = (): SshHostWriteInput | null => {
    const password = passwordInput.current?.value ?? "";
    const privateKey = keyInput.current?.value ?? "";
    const passphrase = passphraseInput.current?.value ?? "";
    const trimmedId = id.trim();
    const trimmedHost = hostName.trim();
    const trimmedUser = username.trim();
    if (trimmedId === "" || trimmedHost === "" || trimmedUser === "") {
      setError(gt`Fill in the alias, host, and username.`);
      return null;
    }
    // Create saves over an existing alias otherwise, silently replacing that host.
    if (!editing && hosts.some((candidate) => candidate.id === trimmedId)) {
      setError(gt`A host with this alias already exists.`);
      return null;
    }
    // A saved credential only covers the auth type it was saved for: switching from a password to
    // a key leaves the machine with no key at all.
    const hasSavedPassword = editing && host?.hasPassword === true;
    const hasSavedPrivateKey = editing && host?.hasPrivateKey === true;
    if (authType === "password" && password === "" && !hasSavedPassword) {
      setError(gt`Enter the SSH password.`);
      return null;
    }
    if (
      authType === "private-key" &&
      privateKey.trim() === "" &&
      privateKeyPath.trim() === "" &&
      !hasSavedPrivateKey
    ) {
      setError(gt`Paste a private key or fill in the local key path.`);
      return null;
    }
    const trimmedPort = port.trim();
    if (!/^\d+$/u.test(trimmedPort)) {
      setError(gt`Enter a port between 1 and 65535.`);
      return null;
    }
    const parsedPort = Number(trimmedPort);
    if (parsedPort < 1 || parsedPort > 65535) {
      setError(gt`Enter a port between 1 and 65535.`);
      return null;
    }
    return {
      id: trimmedId,
      label: label.trim() === "" ? trimmedId : label.trim(),
      host: trimmedHost,
      port: parsedPort,
      username: trimmedUser,
      authType,
      permissionMode,
      strictHostKeyChecking,
      jumpHostId: jumpHostId === "" ? null : jumpHostId,
      ...(password === "" ? {} : { password }),
      ...(privateKey === "" ? {} : { privateKey }),
      ...(passphrase === "" ? {} : { passphrase }),
      ...(privateKeyPath.trim() !== ""
        ? { privateKeyPath: privateKeyPath.trim() }
        : authType === "private-key" && (host?.privateKeyPath ?? "") !== ""
          ? { privateKeyPath: null }
          : {}),
      ...(defaultCwd.trim() === ""
        ? editing
          ? { defaultCwd: "" }
          : {}
        : { defaultCwd: defaultCwd.trim() }),
      ...(description.trim() === ""
        ? editing
          ? { description: "" }
          : {}
        : { description: description.trim() }),
      ...(blockedPatterns.trim() === ""
        ? editing
          ? { blockedPatterns: [] }
          : {}
        : {
            blockedPatterns: blockedPatterns
              .split("\n")
              .map((line) => line.trim())
              .filter((line) => line !== ""),
          }),
      ...(allowedCommands.trim() === ""
        ? editing
          ? { allowedCommands: [] }
          : {}
        : {
            allowedCommands: allowedCommands
              .split(",")
              .map((command) => command.trim())
              .filter((command) => command !== ""),
          }),
    };
  };

  /** Opened against the draft, so a wrong key or port fails before anything is saved. */
  const runTest = async (input: SshHostWriteInput): Promise<SshConnectionTestResult> => {
    const seq = ++testSeqRef.current;
    setTesting(true);
    setError(null);
    const result = await testSshHostDraft(input).catch((failure): SshConnectionTestResult => ({
      ok: false,
      latencyMs: 0,
      error: errorText(failure),
    }));
    if (mountedRef.current && seq === testSeqRef.current) {
      setTestResult(result);
      setAllowSaveAnyway(!result.ok);
      setTesting(false);
    }
    return result;
  };

  const persist = async (
    input: SshHostWriteInput,
    connection?: SshConnectionTestResult,
  ): Promise<void> => {
    // The dialog closed while a probe was in flight; that result must not save anything.
    if (!mountedRef.current) return;
    setBusy(true);
    setError(null);
    try {
      if (editing) await updateSshHost(input);
      else await createSshHost(input);
      const alias = aliasOf(input.id);
      toastManager.add({
        type: "success",
        title: editing ? gt`SSH host updated` : gt`SSH host added`,
        description:
          connection === undefined || !connection.ok
            ? gt`Agents can reference it as ${{ alias }}.`
            : connection.banner === undefined
              ? gt`Connected in ${{ latency: String(connection.latencyMs) }} ms. Agents can reference it as ${{ alias }}.`
              : gt`${{ banner: connection.banner }} in ${{ latency: String(connection.latencyMs) }} ms. Agents can reference it as ${{ alias }}.`,
      });
      onSaved(input.id);
      onOpenChange(false);
    } catch (failure) {
      if (mountedRef.current) setError(errorText(failure));
    }
    if (mountedRef.current) setBusy(false);
  };

  const testConnection = async (): Promise<void> => {
    const input = buildWriteInput();
    if (input === null) return;
    await runTest(input);
  };

  /** A create only saves once the draft really connected; a failure leaves the diagnosis open. */
  const submit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (busy || testing) return;
    const input = buildWriteInput();
    if (input === null) return;
    if (editing) {
      await persist(input);
      return;
    }
    const result = await runTest(input);
    if (!result.ok) return;
    if (!mountedRef.current) return;
    await persist(input, result);
  };

  /** The machine may be off right now; the user decides to keep the configuration anyway. */
  const saveAnyway = async (): Promise<void> => {
    const input = buildWriteInput();
    if (input === null) return;
    await persist(input);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>{editing ? gt`Edit SSH host` : gt`Add SSH host`}</DialogTitle>
            <DialogDescription>
              <T>
                The Hub opens these sessions through the broker, so this browser never holds the
                credentials.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-id"}>{gt`Alias`}</Label>
                  <Input
                    disabled={editing}
                    id={idPrefix + "-id"}
                    placeholder={gt`build-box`}
                    value={id}
                    onChange={(event) => {
                      setId(event.target.value);
                      setAliasEdited(true);
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-label"}>{gt`Display name`}</Label>
                  <Input
                    id={idPrefix + "-label"}
                    placeholder={gt`Build box`}
                    value={label}
                    onChange={(event) => {
                      setLabel(event.target.value);
                      suggestAlias(event.target.value, hostName);
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-host"}>{gt`Host`}</Label>
                  <Input
                    id={idPrefix + "-host"}
                    placeholder={gt`10.0.0.12`}
                    value={hostName}
                    onChange={(event) => {
                      setHostName(event.target.value);
                      suggestAlias(label, event.target.value);
                      resetProbe();
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-port"}>{gt`Port`}</Label>
                  <Input
                    id={idPrefix + "-port"}
                    inputMode="numeric"
                    placeholder="22"
                    value={port}
                    onChange={(event) => {
                      setPort(event.target.value);
                      resetProbe();
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-username"}>{gt`Username`}</Label>
                  <Input
                    id={idPrefix + "-username"}
                    placeholder={gt`root`}
                    value={username}
                    onChange={(event) => {
                      setUsername(event.target.value);
                      resetProbe();
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-auth"}>{gt`Authentication`}</Label>
                  <Select
                    value={authType}
                    onValueChange={(value) => {
                      setAuthType(value === "private-key" ? "private-key" : "password");
                      resetProbe();
                    }}
                  >
                    <SelectTrigger id={idPrefix + "-auth"} className="w-full">
                      <SelectValue>{() => authLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value="password">{gt`Password`}</SelectItem>
                      <SelectItem value="private-key">{gt`Private key`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              </div>
              {authType === "password" ? (
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-password"}>{gt`Password`}</Label>
                  <Input
                    autoComplete="off"
                    id={idPrefix + "-password"}
                    placeholder={
                      editing && host?.hasPassword === true
                        ? gt`Saved, leave blank to keep it`
                        : gt`SSH password`
                    }
                    type="password"
                    ref={passwordInput}
                    onChange={resetProbe}
                  />
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor={idPrefix + "-key"}>{gt`Private key`}</Label>
                    <Textarea
                      id={idPrefix + "-key"}
                      placeholder={
                        editing && host?.hasPrivateKey === true
                          ? gt`A key is saved, leave blank to keep it`
                          : gt`Paste the PEM private key`
                      }
                      ref={keyInput}
                      onChange={resetProbe}
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={idPrefix + "-passphrase"}>
                        {gt`Private key passphrase (optional)`}
                      </Label>
                      <Input
                        autoComplete="off"
                        id={idPrefix + "-passphrase"}
                        placeholder={
                          editing && host?.hasPassphrase === true
                            ? gt`Saved, leave blank to keep it`
                            : gt`Enter the passphrase if the key is encrypted`
                        }
                        type="password"
                        ref={passphraseInput}
                        onChange={resetProbe}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={idPrefix + "-key-path"}>
                        {gt`Local private key path (optional)`}
                      </Label>
                      <Input
                        autoComplete="off"
                        id={idPrefix + "-key-path"}
                        placeholder={gt`/root/.ssh/id_ed25519`}
                        value={privateKeyPath}
                        onChange={(event) => {
                          setPrivateKeyPath(event.target.value);
                          resetProbe();
                        }}
                      />
                      <p className="text-xs text-muted-foreground">
                        {gt`Leave blank to use the key above; a path reads that key file on the Hub's machine instead.`}
                      </p>
                    </div>
                  </div>
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-jump"}>{gt`Jump host`}</Label>
                  <Select
                    value={jumpHostId === "" ? "none" : jumpHostId}
                    onValueChange={(value) => {
                      setJumpHostId(value === null || value === "none" ? "" : value);
                      resetProbe();
                    }}
                  >
                    <SelectTrigger id={idPrefix + "-jump"} className="w-full">
                      <SelectValue>{() => jumpHostLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value="none">{gt`None`}</SelectItem>
                      {jumpHostId !== "" && selectedJumpHost === undefined ? (
                        <SelectItem value={jumpHostId}>
                          {gt`Missing host (${{ id: jumpHostId }})`}
                        </SelectItem>
                      ) : null}
                      {hosts.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {jumpHostOptionLabel(candidate)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={idPrefix + "-permission"}>{gt`Permission mode`}</Label>
                  <Select
                    value={permissionMode}
                    onValueChange={(value) =>
                      setPermissionMode(
                        value === "read-only"
                          ? "read-only"
                          : value === "full"
                            ? "full"
                            : "standard",
                      )
                    }
                  >
                    <SelectTrigger id={idPrefix + "-permission"} className="w-full">
                      <SelectValue>{() => permissionModeLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value="read-only">{gt`Read-only`}</SelectItem>
                      <SelectItem value="standard">
                        {gt`Standard, blocks dangerous commands`}
                      </SelectItem>
                      <SelectItem value="full">{gt`Full access`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              </div>
              <CollapsibleSectionHeader
                expanded={advancedOpen}
                onClick={() => setAdvancedOpen((open) => !open)}
              >
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontalIcon className="size-3" />
                  {gt`Advanced options`}
                </span>
              </CollapsibleSectionHeader>
              {advancedOpen ? (
                <div className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={idPrefix + "-cwd"}>{gt`Default working directory`}</Label>
                      <Input
                        id={idPrefix + "-cwd"}
                        placeholder={gt`/home/deploy`}
                        value={defaultCwd}
                        onChange={(event) => setDefaultCwd(event.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={idPrefix + "-description"}>{gt`Notes`}</Label>
                      <Input
                        id={idPrefix + "-description"}
                        placeholder={gt`What this machine is for`}
                        value={description}
                        onChange={(event) => setDescription(event.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={idPrefix + "-hostkey"}>{gt`Host key verification`}</Label>
                      <Select
                        value={strictHostKeyChecking}
                        onValueChange={(value) => {
                          setStrictHostKeyChecking(
                            value === "yes" ? "yes" : value === "accept-new" ? "accept-new" : "no",
                          );
                          resetProbe();
                        }}
                      >
                        <SelectTrigger id={idPrefix + "-hostkey"} className="w-full">
                          <SelectValue>{() => hostKeyPolicyLabel}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup alignItemWithTrigger={false}>
                          <SelectItem value="no">{gt`Auto-trust (recommended)`}</SelectItem>
                          <SelectItem value="accept-new">{gt`Trust on first connect`}</SelectItem>
                          <SelectItem value="yes">{gt`Strict (require known_hosts)`}</SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={idPrefix + "-blocked"}>{gt`Extra blocked patterns`}</Label>
                    <Textarea
                      id={idPrefix + "-blocked"}
                      placeholder={gt`One regular expression per line`}
                      value={blockedPatterns}
                      onChange={(event) => setBlockedPatterns(event.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={idPrefix + "-allowed"}>{gt`Extra read-only allowlist`}</Label>
                    <Input
                      id={idPrefix + "-allowed"}
                      placeholder={gt`Comma separated commands`}
                      value={allowedCommands}
                      onChange={(event) => setAllowedCommands(event.target.value)}
                    />
                  </div>
                </div>
              ) : null}
            </div>
          </DialogPanel>
          {testResult === null && error === null ? null : (
            <div className="space-y-1.5 border-t px-6 py-3">
              {testResult === null ? null : (
                <div className="flex flex-wrap items-center gap-2">
                  <Badge size="sm" variant={testResult.ok ? "success" : "error"}>
                    {testResult.ok
                      ? gt`Connected · ${{ latency: String(testResult.latencyMs) }} ms`
                      : gt`Connection failed`}
                  </Badge>
                  {testResult.ok && testResult.banner !== undefined ? (
                    <span className="truncate text-xs text-muted-foreground">
                      {testResult.banner}
                    </span>
                  ) : null}
                </div>
              )}
              {testResult !== null && !testResult.ok && testResult.error !== undefined ? (
                <p className="whitespace-pre-wrap break-words text-xs text-destructive">
                  {testResult.error}
                </p>
              ) : null}
              {error === null ? null : (
                <p className="break-words text-xs text-destructive">{error}</p>
              )}
              {allowSaveAnyway && !editing ? (
                <p className="text-xs text-muted-foreground">
                  <T>
                    The connection failed. You can still save this host and connect once the machine
                    is reachable.
                  </T>
                </p>
              ) : null}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="sm:me-auto"
              disabled={busy || testing}
              onClick={() => void testConnection()}
            >
              {testing ? gt`Testing…` : gt`Test connection`}
            </Button>
            {allowSaveAnyway && !editing ? (
              <Button
                type="button"
                variant="secondary"
                disabled={busy || testing}
                onClick={() => void saveAnyway()}
              >
                {gt`Save anyway`}
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {gt`Cancel`}
            </Button>
            <Button type="submit" disabled={busy || testing}>
              {busy ? gt`Saving…` : editing ? gt`Save host` : gt`Test and save`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
