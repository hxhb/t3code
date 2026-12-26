import {
  DesktopServerExposureModeSchema,
  DesktopServerExposureStateSchema,
  DesktopNetworkUpdate,
  DesktopNetworkResult,
} from "@t3tools/contracts/ipc";
import { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopNetwork from "@t3tools/shared/desktopNetwork";
import * as Option from "effect/Option";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopServerExposure from "../../backend/DesktopServerExposure.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const SetTailscaleServeEnabledInput = Schema.Struct({
  enabled: Schema.Boolean,
  port: Schema.optionalKey(Schema.Number),
});

export const getServerExposureState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_SERVER_EXPOSURE_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.getState")(function* () {
    const exposure = yield* DesktopServerExposure.DesktopServerExposure;
    const { port } = yield* exposure.backendConfig;
    const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return {
      ...(yield* exposure.getState),
      ...(port > 0 ? { backendPort: port } : {}),
      ...(settings.backendPort === undefined ? {} : { savedBackendPort: settings.backendPort }),
      backendPortFromEnv: Option.isSome(environment.configuredBackendPort),
    };
  }),
});

export const setBackendNetwork = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_BACKEND_NETWORK_CHANNEL,
  payload: DesktopNetworkUpdate,
  result: DesktopNetworkResult,
  handler: Effect.fn("desktop.ipc.serverExposure.setBackendNetwork")(function* (update) {
    const { port } = yield* (yield* DesktopServerExposure.DesktopServerExposure).backendConfig;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const policy = yield* (yield* DesktopManagedPolicy.DesktopManagedPolicy).read;
    const primary = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
    const probe = Option.getOrUndefined(yield* primary.currentConfig)?.probeWslPorts;
    const result = yield* DesktopNetwork.save(update, {
      port,
      overridden: Option.isSome(environment.configuredBackendPort),
      allowLan: policy?.document.limits?.clients?.includes("remote") ?? !policy,
      ...(probe ? { probeWsl: (candidate: number) => probe([candidate]) } : {}),
      persist: (yield* DesktopAppSettings.DesktopAppSettings).setBackendNetwork,
    });
    if (result === "saved") {
      yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("backend-network");
    }
    return result;
  }),
});

export const setServerExposureMode = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_SERVER_EXPOSURE_MODE_CHANNEL,
  payload: DesktopServerExposureModeSchema,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.setMode")(function* (mode) {
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const change = yield* serverExposure.setMode(mode);
    if (change.requiresRelaunch) {
      yield* lifecycle.relaunch(`serverExposureMode=${mode}`);
    }
    return change.state;
  }),
});

export const setTailscaleServeEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_TAILSCALE_SERVE_ENABLED_CHANNEL,
  payload: SetTailscaleServeEnabledInput,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.setTailscaleServeEnabled")(function* (input) {
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const change = yield* serverExposure.setTailscaleServeEnabled(input);
    if (change.requiresRelaunch) {
      yield* lifecycle.relaunch(
        change.state.tailscaleServeEnabled ? "tailscale-serve-enabled" : "tailscale-serve-disabled",
      );
    }
    return change.state;
  }),
});

export const getAdvertisedEndpoints = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_ADVERTISED_ENDPOINTS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(AdvertisedEndpoint),
  handler: Effect.fn("desktop.ipc.serverExposure.getAdvertisedEndpoints")(function* () {
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    return yield* serverExposure.getAdvertisedEndpoints;
  }),
});
