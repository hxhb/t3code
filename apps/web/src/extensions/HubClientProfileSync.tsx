import { requiredScopesForServerSettingsPatch, type ServerSettingsPatch } from "@t3tools/contracts";
import type { ClientSettingsPatch } from "@t3tools/contracts/settings";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import {
  getClientSettings,
  persistClientSettingsPatch,
  subscribeClientSettings,
} from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import { readEnvironmentScope } from "../state/session";
import { primaryServerSettingsAtom, serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import {
  applyLocalThemeState,
  changedClientSettingsPatch,
  extractSharedServerSettings,
  fetchHubProfile,
  filterHubServerPatchForEnvironment,
  hubExtensionsActiveHere,
  HUB_PROFILE_UPDATED_EVENT,
  hubProfileFromConflict,
  emitHubProfileUpdated,
  probeHubProxyEnabled,
  putHubProfile,
  readHubProfileSyncState,
  readLocalThemeState,
  sharedSettingsMatch,
  THEME_STORAGE_KEYS,
  writeHubProfileSyncState,
  type HubProfileDocument,
} from "./hubProfileSync";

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

/**
 * Keeps this browser's ClientSettings, theme and shared server settings in step with the Hub's
 * profile while the page stays open. Mounted beside LinkedEnvironmentAutoConnector; renders nothing.
 */
export function HubClientProfileSync() {
  const primary = usePrimaryEnvironment();
  const { environments, isReady } = useEnvironments();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, QUIET);
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const lastFingerprint = useRef("");
  // The Hub's profile decides what this page starts from, so nothing may push before the first pull.
  const initialSyncDone = useRef(false);
  // Auto sync may be switched on long after mount, and two triggers must not pull twice.
  const initialSyncInFlight = useRef(false);

  const active =
    hubExtensionsActiveHere() &&
    isReady &&
    primary !== null &&
    primary.connection.phase === "connected";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Hub holds the only answer to this probe, so the page cannot compute it before the reply
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void probeHubProxyEnabled().then((enabled) => {
      if (!cancelled) setProxyEnabled(enabled);
    });
    return () => {
      cancelled = true;
    };
  }, [active]);

  const fingerprintNow = useEffectEvent((): string =>
    JSON.stringify({
      clientSettings: getClientSettings(),
      theme: readLocalThemeState(),
      sharedServerSettings: extractSharedServerSettings(
        appAtomRegistry.get(primaryServerSettingsAtom),
      ),
    }),
  );

  const applySharedSettings = useEffectEvent(async (shared: Readonly<Record<string, unknown>>) => {
    for (const environment of environments) {
      if (environment.connection.phase !== "connected") continue;
      const targetSettings = environment.serverConfig?.settings ?? null;
      if (targetSettings === null) continue;
      const patch = filterHubServerPatchForEnvironment(shared, targetSettings);
      if (Object.keys(patch).length === 0) continue;
      if (sharedSettingsMatch(extractSharedServerSettings(targetSettings), patch)) continue;
      try {
        const scopes = requiredScopesForServerSettingsPatch(patch as ServerSettingsPatch);
        const writable = scopes.every((scope) =>
          readEnvironmentScope(environment.environmentId, scope),
        );
        if (!writable) continue;
      } catch {
        continue;
      }
      await updateSettings({
        environmentId: environment.environmentId,
        input: { patch: patch as ServerSettingsPatch },
      });
    }
  });

  const applyProfile = useEffectEvent(async (profile: HubProfileDocument) => {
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
      await applySharedSettings(profile.sharedServerSettings);
    }
    writeHubProfileSyncState({
      autoSync: readHubProfileSyncState().autoSync,
      lastSyncedRevision: profile.revision,
    });
    lastFingerprint.current = fingerprintNow();
    emitHubProfileUpdated(profile);
  });

  const pushProfile = useEffectEvent(async (expectedRevision?: number) => {
    const shared = extractSharedServerSettings(appAtomRegistry.get(primaryServerSettingsAtom));
    const payload = {
      clientSettings: { ...getClientSettings() } as Record<string, unknown>,
      theme: { ...readLocalThemeState() },
      sharedServerSettings: Object.keys(shared).length === 0 ? null : shared,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    };
    try {
      const result = await putHubProfile(payload);
      recordPushedRevision(result.profile);
      lastFingerprint.current = fingerprintNow();
      emitHubProfileUpdated(result.profile);
    } catch (error) {
      const conflicted = hubProfileFromConflict(error);
      if (conflicted === null) {
        console.warn("[hub-profile-sync] push failed", { error });
        return;
      }
      // Our payload is the whole local state, so re-sending it over the newer revision merges in one step.
      try {
        const retried = await putHubProfile({
          ...payload,
          expectedRevision: conflicted.revision,
        });
        recordPushedRevision(retried.profile);
        lastFingerprint.current = fingerprintNow();
        emitHubProfileUpdated(retried.profile);
      } catch (retryError) {
        console.warn("[hub-profile-sync] push after conflict failed", { error: retryError });
      }
    }
  });

  const pullProfile = useEffectEvent(async () => {
    const state = readHubProfileSyncState();
    const remote = await fetchHubProfile();
    if (!remote.exists || remote.profile === null) {
      await pushProfile(undefined);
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
      await pullProfile();
    } catch (error) {
      console.warn("[hub-profile-sync] initial sync failed", { error });
    } finally {
      initialSyncInFlight.current = false;
      initialSyncDone.current = true;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscriptions to the settings stores are what tell this page a local edit happened
  useEffect(() => {
    if (!active || !proxyEnabled) {
      initialSyncDone.current = false;
      return;
    }
    let timer: number | null = null;

    const schedule = () => {
      if (!initialSyncDone.current) return;
      if (!readHubProfileSyncState().autoSync) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (fingerprintNow() === lastFingerprint.current) return;
        void pushProfile(undefined);
      }, PUSH_DEBOUNCE_MS);
    };

    if (readHubProfileSyncState().autoSync) {
      void ensureInitialSync();
    }

    const unsubscribeClient = subscribeClientSettings(schedule);
    const unsubscribeServer = appAtomRegistry.subscribe(primaryServerSettingsAtom, schedule);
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
      window.removeEventListener("storage", onThemeChanged);
      window.removeEventListener(HUB_PROFILE_UPDATED_EVENT, onProfileUpdated);
    };
  }, [active, proxyEnabled]);

  return null;
}
