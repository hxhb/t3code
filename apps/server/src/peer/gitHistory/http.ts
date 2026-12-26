import {
  authScopeRequiredResponse,
  AuthFilesystemReadScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { GitHistoryError, GitHistoryRequest, GitHistoryService } from "./GitHistoryService.ts";

export const GIT_HISTORY_ROUTE = "/api/git-history";

const MAX_BODY_BYTES = 16 * 1024;
const REQUEST_TIMEOUT = "20 seconds";
const NO_STORE = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

const decodeRequest = Schema.decodeUnknownEffect(GitHistoryRequest);

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { ...NO_STORE, ...headers },
  });

const failureStatus = (reason: GitHistoryError["reason"]): number => {
  switch (reason) {
    case "workspace_not_allowed":
      return 403;
    case "branch_not_found":
    case "snapshot_not_found":
      // 409 keeps a deleted ref or an expired page snapshot distinct from an old server that has
      // no history route at all (404), which clients report as "update the server".
      return 409;
    case "rate_limited":
      return 429;
    case "history_too_large":
      return 413;
    case "git_failed":
      return 500;
    case "not_a_repository":
    case "unsupported_vcs":
    case "invalid_branch":
      return 400;
  }
};

const readJson: Effect.Effect<
  HttpServerResponse.HttpServerResponse | Option.Option<unknown>,
  never,
  HttpServerRequest.HttpServerRequest
> = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? "0") > MAX_BODY_BYTES) {
    return json(413, { error: "request_too_large" });
  }
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.option,
  );
});

const authenticate: Effect.Effect<
  EnvironmentAuth.AuthenticatedSession | HttpServerResponse.HttpServerResponse,
  never,
  EnvironmentAuth.EnvironmentAuth | HttpServerRequest.HttpServerRequest
> = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* Effect.result(auth.authenticateHttpRequest(request));
  if (Result.isFailure(session)) {
    if (EnvironmentAuth.isServerAuthCredentialError(session.failure)) {
      return json(401, { error: "unauthorized" });
    }
    yield* Effect.logError("Could not authenticate a git history request.", {
      cause: session.failure,
    });
    return json(500, { error: "internal_error" });
  }
  if (
    !sessionGrantsScope(
      {
        authenticated: true,
        scopes: session.success.scopes,
      },
      AuthFilesystemReadScope,
    )
  ) {
    return json(403, {
      error: "insufficient_scope",
      ...authScopeRequiredResponse(AuthFilesystemReadScope),
    });
  }
  return session.success;
});

export const layer = HttpRouter.add(
  "POST",
  GIT_HISTORY_ROUTE,
  Effect.gen(function* () {
    const session = yield* authenticate;
    if (HttpServerResponse.isHttpServerResponse(session)) return session;

    const body = yield* readJson;
    if (HttpServerResponse.isHttpServerResponse(body)) return body;
    if (Option.isNone(body)) return json(400, { error: "invalid_request" });
    const decoded = yield* decodeRequest(body.value).pipe(Effect.option);
    if (Option.isNone(decoded)) return json(400, { error: "invalid_request" });

    const history = yield* GitHistoryService;
    const outcome = yield* Effect.result(
      history
        .read(decoded.value, { callerId: session.sessionId })
        .pipe(Effect.timeoutOption(REQUEST_TIMEOUT)),
    );
    if (Result.isFailure(outcome)) {
      const error = outcome.failure;
      if (error.reason === "git_failed") {
        yield* Effect.logError("Git history request failed.", { cause: error.cause });
      }
      return json(
        failureStatus(error.reason),
        {
          error: error.reason,
          ...(error.retryAfterSeconds === undefined
            ? {}
            : { retryAfterSeconds: error.retryAfterSeconds }),
        },
        error.retryAfterSeconds === undefined
          ? {}
          : { "retry-after": String(error.retryAfterSeconds) },
      );
    }
    if (Option.isNone(outcome.success)) return json(504, { error: "timeout" });
    return json(200, outcome.success.value);
  }),
);
