import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { environmentEndpointUrl } from "./endpoint.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
} from "../rpc/http.ts";
import { environmentRequestCredentials } from "../rpc/originCredentials.ts";

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;

export const fetchRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
  readonly hedge?: boolean;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "metadata");
  const requestUrl = environmentEndpointUrl(input.httpBaseUrl, "/.well-known/t3/environment");
  // The runtime-wide default follows the primary environment's origin, so a remote machine
  // reached across origins has to state its own rule or the browser drops the response.
  const credentials = environmentRequestCredentials(requestUrl);
  const inheritedRequestInit = Option.getOrUndefined(
    yield* Effect.serviceOption(FetchHttpClient.RequestInit),
  );
  const request =
    credentials === undefined
      ? client.descriptor()
      : client.descriptor().pipe(
          Effect.provideService(FetchHttpClient.RequestInit, {
            ...inheritedRequestInit,
            credentials,
          }),
        );
  return yield* executeEnvironmentHttpRequest(
    requestUrl,
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    input.hedge === false ? request : hedgeIdempotentRequest(request),
  );
});
