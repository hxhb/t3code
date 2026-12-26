import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  requiredScopesForServerSettingsPatch,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { ClientSettingsPatch } from "@t3tools/contracts/settings";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../appearanceFonts";
import { subscribeLocalStorageKey } from "../hooks/useLocalStorage";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
  subscribeClientSettings,
} from "../hooks/useSettings";
import { subscribeRenderedAppearance } from "../hooks/useTheme";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";
import { primaryServerSettingsAtom, serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { subscribeToCustomThemes } from "../themePalette";
import {
  applyLocalThemeState,
  changedClientSettingsPatch,
  extractSharedClientSettings,
  extractSharedServerSettings,
  fetchHubProfile,
  filterHubServerPatchForEnvironment,
  hubExtensionsActiveHere,
  HUB_PROFILE_UPDATED_EVENT,
  hubProfileFromConflict,
  emitHubProfileUpdated,
  onlyChangedSharedSettings,
  probeHubProxyEnabledWithRetry,
  putHubProfile,
  readHubProfileSyncState,
  readLocalThemeState,
  THEME_STORAGE_KEYS,
  writeHubProfileSyncState,
  type HubProfileDocument,
} from "./hubProfileSync";
import { THREAD_AUTO_RESET_STORAGE_KEY } from "./threadAutoReset";

/** A local edit waits for the user to stop; one save should reach the Hub, not each keystroke. */
const PUSH_DEBOUNCE_MS = 1200;

const QUIET = { reportFailure: false, reportDefect: false } as const;

/** A push records the revision it produced, so the next pull does not replay it. */
const recordPushedRevision = (profile: HubProfileDocument | null): void => {
  if (profile === null) return;
  writeHubProfileSyncState({
    autoSync: readHubProfileSyncState().autoSync,
    lastSyncedRevision: profile.revision,
  });
};

export interface SettingsWriteSets {
  readonly settings: ReadonlySet<EnvironmentId>;
  readonly providers: ReadonlySet<EnvironmentId>;
  readonly access: ReadonlySet<EnvironmentId>;
  readonly orchestration: ReadonlySet<EnvironmentId>;
}

/**
 * A settings patch needs one of four scopes, and a machine whose session is still loading grants
 * none yet. Reading every set reactively lets a late-arriving scope retry instead of skipping.
 */
export function useSettingsWriteSets(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): SettingsWriteSets {
  return {
    settings: useEnvironmentsWithScope(environments, AuthSettingsWriteScope),
    providers: useEnvironmentsWithScope(environments, AuthProvidersManageScope),
    access: useEnvironmentsWithScope(environments, AuthAccessWriteScope),
    orchestration: useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope),
  };
}

function canWriteSettings(
  sets: SettingsWriteSets,
  environmentId: EnvironmentId,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
): boolean {
  return scopes.every((scope) =>
    scope === AuthProvidersManageScope
      ? sets.providers.has(environmentId)
      : scope === AuthAccessWriteScope
        ? sets.access.has(environmentId)
        : scope === AuthOrchestrationOperateScope
          ? sets.orchestration.has(environmentId)
          : sets.settings.has(environmentId),
  );
}

/**
 * Keeps the fields this session may write. One field that needs `providers:manage` or
 * `access:write` must not cost the whole batch, so each key is checked on its own.
 */
export function filterPatchByHeldScopes(
  patch: Readonly<Record<string, unknown>>,
  environmentId: EnvironmentId,
  sets: SettingsWriteSets,
): Record<string, unknown> {
  const writable: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    let scopes: ReadonlyArray<AuthEnvironmentScope>;
    try {
      scopes = requiredScopesForServerSettingsPatch({ [key]: value } as ServerSettingsPatch);
    } catch {
      continue;
    }
    if (canWriteSettings(sets, environmentId, scopes)) writable[key] = value;
  }
  return writable;
}

/**
 * Keeps this browser's ClientSettings, theme and shared server settings in step with the Hub's
 * profile while the page stays open. Mounted beside LinkedEnvironmentAutoConnector; renders nothing.
 */
export function HubClientProfileSync() {
  const primary = usePrimaryEnvironment();
  const { environments, isReady } = useEnvironments();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, QUIET);
  const writeSets = useSettingsWriteSets(environments);
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const lastFingerprint = useRef("");
  // The Hub's profile decides what this page starts from, so nothing may push before the first pull.
  const initialSyncDone = useRef(false);
  // Auto sync may be switched on long after mount, and two triggers must not pull twice.
  const initialSyncInFlight = useRef(false);
  // Applying the Hub's profile rewrites the very stores these subscriptions listen to.
  const applyingRemoteRef = useRef(false);
  // What the last applied profile left behind, so its own late echo is the only thing ignored.
  const pulledFingerprintRef = useRef("");
  // The shared settings of the last applied profile, so a machine linked afterwards can catch up.
  const lastAppliedSharedRef = useRef<{
    readonly revision: number;
    readonly shared: Readonly<Record<string, unknown>>;
  } | null>(null);
  // Which profile revision each machine already reconciled, so an echo never rewrites a machine.
  const sharedRevisionAppliedRef = useRef(new Map<string, number>());

  const active =
    hubExtensionsActiveHere() &&
    isReady &&
    primary !== null &&
    primary.connection.phase === "connected" &&
    // No settings snapshot yet: pushing would send this browser's defaults over the Hub's.
    primary.serverConfig !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Hub holds the only answer to this probe, so the page cannot compute it before the reply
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

  const fingerprintNow = useEffectEvent((): string =>
    JSON.stringify({
      clientSettings: extractSharedClientSettings({ ...getClientSettings() }),
      theme: readLocalThemeState(),
      sharedServerSettings: extractSharedServerSettings(
        appAtomRegistry.get(primaryServerSettingsAtom),
      ),
    }),
  );

  const applySharedSettings = useEffectEvent(
    async (
      shared: Readonly<Record<string, unknown>>,
      revision: number,
      sets: SettingsWriteSets,
    ) => {
      for (const environment of environments) {
        if (environment.connection.phase !== "connected") continue;
        const targetSettings = environment.serverConfig?.settings ?? null;
        if (targetSettings === null) continue;
        const changed = onlyChangedSharedSettings(
          filterHubServerPatchForEnvironment(shared, targetSettings),
          targetSettings,
        );
        if (Object.keys(changed).length === 0) {
          sharedRevisionAppliedRef.current.set(environment.environmentId, revision);
          continue;
        }
        const writable = filterPatchByHeldScopes(changed, environment.environmentId, sets);
        if (Object.keys(writable).length === 0) continue;
        const result = await updateSettings({
          environmentId: environment.environmentId,
          input: { patch: writable as ServerSettingsPatch },
        });
        // Fields this session cannot write stay pending, so a scope that arrives later retries.
        if (
          result._tag === "Success" &&
          Object.keys(writable).length === Object.keys(changed).length
        ) {
          sharedRevisionAppliedRef.current.set(environment.environmentId, revision);
        }
      }
    },
  );

  const reconcileSharedSettings = useEffectEvent(
    async (
      shared: Readonly<Record<string, unknown>>,
      revision: number,
      sets: SettingsWriteSets,
    ) => {
      // Several triggers may name the same profile; the per-key diff makes a repeat a no-op.
      await applySharedSettings(shared, revision, sets);
    },
  );

  const applyProfile = useEffectEvent(async (profile: HubProfileDocument) => {
    applyingRemoteRef.current = true;
    await (async () => {
      if (profile.clientSettings !== null) {
        const clientPatch = changedClientSettingsPatch(profile.clientSettings, {
          ...getClientSettings(),
        });
        if (Object.keys(clientPatch).length > 0) {
          await persistClientSettingsPatch(clientPatch as ClientSettingsPatch);
        }
      }
      applyLocalThemeState(profile.theme);
      if (profile.sharedServerSettings !== null) {
        lastAppliedSharedRef.current = {
          revision: profile.revision,
          shared: profile.sharedServerSettings,
        };
        await reconcileSharedSettings(profile.sharedServerSettings, profile.revision, writeSets);
      }
      writeHubProfileSyncState({
        autoSync: readHubProfileSyncState().autoSync,
        lastSyncedRevision: profile.revision,
      });
      const fingerprint = fingerprintNow();
      pulledFingerprintRef.current = fingerprint;
      lastFingerprint.current = fingerprint;
    })().finally(() => {
      applyingRemoteRef.current = false;
    });
    emitHubProfileUpdated(profile);
  });

  const pushProfile = useEffectEvent(async (): Promise<void> => {
    const state = readHubProfileSyncState();
    const shared = extractSharedServerSettings(appAtomRegistry.get(primaryServerSettingsAtom));
    const payload = {
      clientSettings: extractSharedClientSettings({ ...getClientSettings() }),
      theme: { ...readLocalThemeState() },
      sharedServerSettings: Object.keys(shared).length === 0 ? null : shared,
      ...(state.lastSyncedRevision > 0 ? { expectedRevision: state.lastSyncedRevision } : {}),
    };
    try {
      const result = await putHubProfile(payload);
      recordPushedRevision(result.profile);
      // The Hub now holds this state, so a later edit must never match a stale pull baseline.
      pulledFingerprintRef.current = "";
      lastFingerprint.current = fingerprintNow();
      emitHubProfileUpdated(result.profile);
    } catch (error) {
      const conflicted = hubProfileFromConflict(error);
      if (conflicted === null) {
        console.warn("[hub-profile-sync] push failed", { error });
        return;
      }
      // Another client wrote a newer revision. Adopt it rather than sending this stale snapshot
      // over their changes; the next local edit pushes the merged state.
      console.warn("[hub-profile-sync] push conflicted; applying the Hub's revision", {
        revision: conflicted.revision,
      });
      await applyProfile(conflicted);
    }
  });

  const pullProfile = useEffectEvent(async () => {
    const state = readHubProfileSyncState();
    const remote = await fetchHubProfile();
    if (!remote.exists || remote.profile === null) {
      await pushProfile();
      return;
    }
    if (remote.profile.revision > state.lastSyncedRevision || state.lastSyncedRevision === 0) {
      await applyProfile(remote.profile);
      return;
    }
    // The page came up on a revision it already applied: baseline the fingerprint so the first
    // local edit pushes instead of the reload echoing the profile back.
    lastFingerprint.current = fingerprintNow();
  });

  const ensureInitialSync = useEffectEvent(async (): Promise<void> => {
    if (initialSyncDone.current || initialSyncInFlight.current) return;
    initialSyncInFlight.current = true;
    try {
      // Defaults before hydration would look like local edits and overwrite the Hub's profile.
      await ensureClientSettingsHydrated();
      await pullProfile();
      initialSyncDone.current = true;
    } catch (error) {
      // Leave the flag unset so switching auto sync back on retries the pull.
      console.warn("[hub-profile-sync] initial sync failed", { error });
    }
    initialSyncInFlight.current = false;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscriptions to the settings and theme stores are what tell this page a local edit happened
  useEffect(() => {
    if (!active || !proxyEnabled) {
      initialSyncDone.current = false;
      // A different Hub has different machines; the last profile must not leak into them.
      lastAppliedSharedRef.current = null;
      sharedRevisionAppliedRef.current.clear();
      return;
    }
    let timer: number | null = null;

    const schedule = () => {
      // A pull's own writes are not local edits.
      if (applyingRemoteRef.current) return;
      if (!initialSyncDone.current) return;
      if (!readHubProfileSyncState().autoSync) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (applyingRemoteRef.current) return;
        const fingerprint = fingerprintNow();
        // A pull's settings echo can land after the debounce. Only that exact state is an echo;
        // an edit made in the same window changes the fingerprint and must still push.
        if (fingerprint === pulledFingerprintRef.current) {
          lastFingerprint.current = fingerprint;
          return;
        }
        if (fingerprint === lastFingerprint.current) return;
        void pushProfile();
      }, PUSH_DEBOUNCE_MS);
    };

    if (readHubProfileSyncState().autoSync) {
      void ensureInitialSync();
    }

    const unsubscribeClient = subscribeClientSettings(schedule);
    const unsubscribeServer = appAtomRegistry.subscribe(primaryServerSettingsAtom, schedule);
    // Same-tab edits never fire a trusted StorageEvent, so each store asks for its own listener.
    const unsubscribeAppearance = subscribeRenderedAppearance(schedule);
    const unsubscribeCustomThemes = subscribeToCustomThemes(schedule);
    const unsubscribeTypography = subscribeLocalStorageKey(
      TYPOGRAPHY_ADVANCED_STORAGE_KEY,
      schedule,
    );
    const unsubscribeAutoReset = subscribeLocalStorageKey(THREAD_AUTO_RESET_STORAGE_KEY, schedule);
    const themeKeys: ReadonlySet<string> = new Set(THEME_STORAGE_KEYS);
    const onThemeChanged = (event: StorageEvent) => {
      // applyLocalThemeState replays its own writes as synthetic events; another tab's are trusted.
      if (!event.isTrusted || event.key === null || !themeKeys.has(event.key)) return;
      schedule();
    };
    const onProfileUpdated = () => {
      // Turning auto sync on has to pull too, so a page that never synced still starts from the Hub.
      if (readHubProfileSyncState().autoSync && !initialSyncDone.current) {
        void ensureInitialSync();
        return;
      }
      lastFingerprint.current = fingerprintNow();
    };
    window.addEventListener("storage", onThemeChanged);
    window.addEventListener(HUB_PROFILE_UPDATED_EVENT, onProfileUpdated);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unsubscribeClient();
      unsubscribeServer();
      unsubscribeAppearance();
      unsubscribeCustomThemes();
      unsubscribeTypography();
      unsubscribeAutoReset();
      window.removeEventListener("storage", onThemeChanged);
      window.removeEventListener(HUB_PROFILE_UPDATED_EVENT, onProfileUpdated);
    };
  }, [active, proxyEnabled]);

  // Machines linked after the pull arrive connected with a settings snapshot: give them what this
  // page already applied, and retry machines whose scopes arrive with that snapshot.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a newly connected machine and a session scope that arrives after it live outside this component
  useEffect(() => {
    if (!active || !proxyEnabled || !initialSyncDone.current) return;
    const applied = lastAppliedSharedRef.current;
    if (applied === null) return;
    const pending = environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig !== null &&
        sharedRevisionAppliedRef.current.get(environment.environmentId) !== applied.revision,
    );
    if (!pending) return;
    const sets: SettingsWriteSets = {
      settings: writeSets.settings,
      providers: writeSets.providers,
      access: writeSets.access,
      orchestration: writeSets.orchestration,
    };
    void reconcileSharedSettings(applied.shared, applied.revision, sets);
  }, [
    active,
    proxyEnabled,
    environments,
    writeSets.settings,
    writeSets.providers,
    writeSets.access,
    writeSets.orchestration,
  ]);

  return null;
}
