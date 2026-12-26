import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { type PreparedConnection, PrimaryConnectionTarget } from "../connection/model.ts";
import { environmentMcpUrl } from "../connection/presentation.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { connectedPairingEndpoints, resolveCurrentOriginPairingUrl } from "../environmentAccess.ts";
import { webhookAddress } from "../webhookAddress.ts";
import {
  getEnvironmentSpeechStreamUrl,
  startOpenRouterSignIn,
  startSpeechSynthesis,
} from "../voice-input/environment.ts";
import * as RpcHttp from "./http.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

const TARGET = new PrimaryConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Hub",
  httpBaseUrl: "https://hub.example.test/proxy/env/environment-1/",
  wsBaseUrl: "wss://hub.example.test/proxy/env/environment-1/",
});

const PROXIED: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: "Hub",
  httpBaseUrl: "https://hub.example.test/proxy/env/environment-1/",
  socketUrl: "wss://hub.example.test/proxy/env/environment-1/ws",
  httpAuthorization: null,
  target: TARGET,
};

const DIRECT: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: "Direct",
  httpBaseUrl: "https://environment.example.test/",
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: new PrimaryConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Direct",
    httpBaseUrl: "https://environment.example.test/",
    wsBaseUrl: "wss://environment.example.test/ws",
  }),
};

const respondWith = (response: Response) =>
  RpcHttp.layerRemoteHttpClient(() => Promise.resolve(response));

describe("voice endpoints under a peer proxy", () => {
  it.effect("keeps the proxy base path on the streaming transcription websocket", () =>
    Effect.gen(function* () {
      const url = yield* getEnvironmentSpeechStreamUrl(PROXIED).pipe(
        Effect.provide(
          respondWith(Response.json({ ticket: "ticket-1", expiresAt: "2026-05-01T12:05:00.000Z" })),
        ),
      );

      expect(url).toBe("wss://hub.example.test/proxy/env/environment-1/ws/voice?wsTicket=ticket-1");
    }),
  );

  it.effect("keeps the proxy base path on the synthesis audio stream", () =>
    Effect.gen(function* () {
      const synthesis = yield* startSpeechSynthesis(PROXIED, "local", {
        text: "Hello",
        model: "",
        voice: "",
        speed: 1,
        language: "en",
      }).pipe(Effect.provide(respondWith(Response.json({ token: "stream-token" }))));

      expect(synthesis).toEqual({
        url: "https://hub.example.test/proxy/env/environment-1/api/voice/synthesis/audio?token=stream-token",
        token: "stream-token",
      });
    }),
  );

  it.effect("leaves an ordinary origin's paths untouched", () =>
    Effect.gen(function* () {
      const speech = yield* getEnvironmentSpeechStreamUrl(DIRECT).pipe(
        Effect.provide(
          respondWith(Response.json({ ticket: "ticket-2", expiresAt: "2026-05-01T12:05:00.000Z" })),
        ),
      );
      const synthesis = yield* startSpeechSynthesis(DIRECT, "local", {
        text: "Hello",
        model: "",
        voice: "",
        speed: 1,
        language: "en",
      }).pipe(Effect.provide(respondWith(Response.json({ token: "stream-token" }))));

      expect(speech).toBe("wss://environment.example.test/ws/voice?wsTicket=ticket-2");
      expect(synthesis.url).toBe(
        "https://environment.example.test/api/voice/synthesis/audio?token=stream-token",
      );
    }),
  );
});

describe("startOpenRouterSignIn", () => {
  const signIn = (prepared: PreparedConnection) =>
    Effect.gen(function* () {
      let requestedCallback: string | null | undefined;
      const result = yield* startOpenRouterSignIn(prepared).pipe(
        Effect.provide(
          RpcHttp.layerRemoteHttpClient(async (input, init) => {
            const request = new Request(input, init);
            requestedCallback = ((await request.json()) as { callbackUrl: string | null })
              .callbackUrl;
            return Response.json({
              authorizationUrl: "https://openrouter.ai/auth",
              state: "state-1",
            });
          }),
        ),
      );
      return { result, requestedCallback };
    });

  it.effect("asks for a pasted code when the hub proxy cannot be reached directly", () =>
    Effect.gen(function* () {
      const { result, requestedCallback } = yield* signIn(PROXIED);

      expect(requestedCallback).toBeNull();
      expect(result.pasteCode).toBe(true);
    }),
  );

  it.effect("keeps a callback the environment can reach itself", () =>
    Effect.gen(function* () {
      const { result, requestedCallback } = yield* signIn(DIRECT);

      expect(requestedCallback).toBe(
        "https://environment.example.test/api/voice/cloud/openrouter/callback",
      );
      expect(result.pasteCode).toBe(false);
    }),
  );
});

const withPageOrigin = <A, E, R>(origin: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
      Object.defineProperty(globalThis, "location", { configurable: true, value: { origin } });
      return previous;
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) {
          Reflect.deleteProperty(globalThis, "location");
        } else {
          Object.defineProperty(globalThis, "location", previous);
        }
      }),
  );

describe("fetchRemoteEnvironmentDescriptor", () => {
  it.effect("keeps the request init its caller provided", () =>
    withPageOrigin(
      "http://app.example.test",
      Effect.gen(function* () {
        const inits: Array<RequestInit> = [];
        const descriptor = yield* fetchRemoteEnvironmentDescriptor({
          httpBaseUrl: "http://remote.example.test/",
        }).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
          Effect.provide(
            RpcHttp.layerRemoteHttpClient((_input, init) => {
              inits.push(init ?? {});
              return Promise.resolve(
                Response.json({
                  environmentId: "environment-remote",
                  label: "Remote environment",
                  platform: { os: "linux", arch: "x64" },
                  serverVersion: "0.0.0-test",
                  capabilities: { repositoryIdentity: true },
                }),
              );
            }),
          ),
        );

        expect(descriptor.environmentId).toBe("environment-remote");
        expect(inits[0]).toMatchObject({ cache: "no-store", credentials: "omit" });
      }),
    ),
  );
});

const entryFor = (target: PrimaryConnectionTarget): ConnectionCatalogEntry => ({
  target,
  profile: Option.none(),
  enabled: true,
});

describe("addresses shared outside the Hub session", () => {
  it("skips the Hub route but keeps direct addresses for pairing", () => {
    const endpoints = connectedPairingEndpoints({
      entry: entryFor(TARGET),
      prepared: PROXIED,
      directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.5:3773/" }],
      connectHttpBaseUrl: undefined,
    });
    expect(endpoints.map((endpoint) => endpoint.httpBaseUrl)).toEqual(["http://192.168.1.5:3773/"]);
    expect(resolveCurrentOriginPairingUrl("code", PROXIED.httpBaseUrl)).toBeNull();
  });

  it("never turns a peer webhook into a Hub webhook, and preserves public or direct URLs", () => {
    const endpoint = { path: "/api/hooks/task/code", url: null, hasSecret: true };
    expect(webhookAddress(endpoint, PROXIED.httpBaseUrl)).toEqual(webhookAddress(endpoint, null));
    expect(webhookAddress(endpoint, DIRECT.httpBaseUrl).address).toBe(
      "https://environment.example.test/api/hooks/task/code",
    );
    const url = "https://relay.example.test/api/hooks/task/code";
    expect(webhookAddress({ ...endpoint, url }, PROXIED.httpBaseUrl)).toMatchObject({
      address: url,
      copyable: true,
    });
  });
});

describe("environmentMcpUrl", () => {
  it("does not offer the hub's own MCP endpoint for a proxied route", () => {
    expect(environmentMcpUrl({ entry: entryFor(TARGET) })).toBeNull();
  });

  it("keeps the hub's MCP endpoint for an ordinary origin", () => {
    expect(
      environmentMcpUrl({
        entry: entryFor(
          new PrimaryConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "Direct",
            httpBaseUrl: "https://environment.example.test/",
            wsBaseUrl: "wss://environment.example.test/ws",
          }),
        ),
      }),
    ).toBe("https://environment.example.test/mcp");
  });
});
