import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { DesktopBridge, DesktopServerExposureState } from "@t3tools/contracts/ipc";
import { parseLanCidrs } from "@t3tools/shared/lanCidrs";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useOptionalSettingsScope } from "../components/settings/SettingsScopeContext";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { requestConfirmDialog } from "../confirmDialog";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import {
  desktopNetworkAccessStateAtom,
  refreshDesktopNetworkAccessState,
} from "../state/desktopNetworkAccess";
import { usePrimaryEnvironment } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";

export function DesktopNetworkSettings() {
  const messages = useMessages();
  const primary = usePrimaryEnvironment();
  const environmentId = primary?.environmentId ?? null;
  const scope = useOptionalSettingsScope()?.scope;
  const local =
    !scope ||
    scope.kind === "all" ||
    (scope.kind === "environment" && scope.environmentId === environmentId);
  const allowed = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const enabled = local && allowed && !isLocalEnvironmentDisabled();
  const access = useEnvironmentQuery(enabled ? desktopNetworkAccessStateAtom : null, messages);
  const state = access.data?.serverExposureState;
  const bridge = window.desktopBridge;
  if (!enabled || !state?.backendPort || !environmentId || !bridge) return null;
  return (
    <DesktopNetworkForm
      key={`${environmentId}-${state.backendPort}-${state.savedBackendPort}-${state.lanExtraCidrs}`}
      state={state}
      allowLan={
        !managedCapabilityDenial(primary?.serverConfig?.managedPolicy, "remoteClients", messages)
      }
      onSave={async (update) => {
        if (!readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope)) return "conflict";
        const result = await bridge.setBackendNetwork(update);
        if (result === "conflict") refreshDesktopNetworkAccessState();
        return result;
      }}
    />
  );
}

export function DesktopNetworkForm({
  state,
  allowLan,
  onSave,
}: {
  state: DesktopServerExposureState;
  allowLan: boolean;
  onSave: DesktopBridge["setBackendNetwork"];
}) {
  const gt = useGT();
  const active = state.backendPort;
  const saved = state.savedBackendPort ?? null;
  const fromEnv = state.backendPortFromEnv;
  const previous = { port: saved, cidrs: state.lanExtraCidrs ?? "" };
  const [draft, setDraft] = useState(String((fromEnv ? active : saved) ?? ""));
  const [networks, setNetworks] = useState(previous.cidrs);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const port = fromEnv ? saved : draft === "" ? null : Number(draft);
  const invalid =
    !fromEnv && port !== null && (!/^\d{1,5}$/.test(draft) || port < 1 || port > 65535);
  const cidrs = parseLanCidrs(allowLan ? networks : previous.cidrs)?.join(",");
  const fallback = !fromEnv && saved !== null && saved !== active;
  const unchanged = port === saved && cidrs === previous.cidrs && !fallback;
  const portTitle = gt`Server listening port`;
  const lanTitle = gt`Additional LAN networks`;
  const submit = async (form: HTMLFormElement) => {
    if (invalid || cidrs === undefined || unchanged || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError("");
    try {
      const clearing = previous.cidrs !== "" && !cidrs;
      const confirmed = await requestConfirmDialog(
        clearing
          ? gt`Clearing the list restores access on all interfaces when network access is on. Save both settings and restart T3 Code?`
          : gt`Save the network settings and restart T3 Code? Running tasks may be interrupted.`,
        clearing ? { variant: "destructive" } : {},
      );
      if (confirmed && form.isConnected) {
        const result = await onSave({ previous, next: { port, cidrs } });
        if (result === "unavailable") setError(gt`This port is unavailable. Choose another port.`);
        if (result === "wsl-unavailable")
          setError(gt`WSL cannot bind this port. Choose another port.`);
        if (result === "probe-failed")
          setError(gt`Could not check the port in WSL. Check the distribution and try again.`);
        if (result === "conflict")
          setError(gt`The network settings changed. Reopen Settings and try again.`);
        if (result === "invalid") setError(gt`Check the IPv4 networks and try again.`);
      }
    } catch {
      setError(gt`Could not save the network settings.`);
    }
    pending.current = false;
    if (form.isConnected) setSaving(false);
  };
  return (
    <SettingsSection title={gt`Desktop network`}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit(event.currentTarget);
        }}
      >
        <SettingsRow
          title={portTitle}
          description={
            state.portFallback === "wsl"
              ? gt`The port was unavailable in WSL. This session uses ${{ active }}. Your preferred port is unchanged.`
              : state.portFallback === "windows"
                ? gt`The port was unavailable on the host. This session uses ${{ active }}. Your preferred port is unchanged.`
                : fromEnv
                  ? gt`Port ${{ active }} is set by T3CODE_PORT. Remove the variable and restart to edit it here.`
                  : fallback
                    ? gt`The saved port was unavailable. Currently using ${{ active }}. Save again to retry.`
                    : gt`Currently using ${{ active }}. Leave blank to find a free port starting at 3773.`
          }
          control={
            <div className="flex items-center gap-2">
              <div className="w-28">
                <Input
                  aria-label={portTitle}
                  aria-invalid={invalid}
                  disabled={saving || fromEnv}
                  inputMode="numeric"
                  placeholder={gt`Automatic`}
                  value={draft}
                  onChange={(event) => {
                    setError("");
                    setDraft(event.target.value);
                  }}
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                disabled={saving || fromEnv || !draft}
                onClick={() => {
                  setError("");
                  setDraft("");
                }}
              >{gt`Restore default`}</Button>
            </div>
          }
          status={
            invalid ? (
              <span
                role="alert"
                className="text-destructive"
              >{gt`Enter a whole number from 1 to 65535.`}</span>
            ) : null
          }
        />
        {allowLan ? (
          <SettingsRow
            title={lanTitle}
            description={gt`Enter trusted IPv4 networks separated by commas. Include the computer and VPN source networks. With network access on, only private and listed networks can connect. Clearing the list restores access on all interfaces.`}
          >
            <div className="py-2">
              <Input
                aria-label={lanTitle}
                aria-invalid={cidrs === undefined}
                disabled={saving}
                spellCheck={false}
                placeholder="203.0.113.0/24, 198.51.100.0/24"
                value={networks}
                onChange={(event) => {
                  setError("");
                  setNetworks(event.target.value);
                }}
              />
              {cidrs === undefined ? (
                <p
                  role="alert"
                  className="mt-2 text-xs text-destructive"
                >{gt`Use an IPv4 network address and prefix, such as 203.0.113.0/24. Reserved ranges and /0 are not allowed.`}</p>
              ) : null}
            </div>
          </SettingsRow>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-3 px-4 py-3">
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <Button
            type="submit"
            disabled={saving || invalid || cidrs === undefined || unchanged}
          >{gt`Save and restart`}</Button>
        </div>
      </form>
    </SettingsSection>
  );
}
