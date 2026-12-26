import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthSourceControlWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as GitHistoryService from "./GitHistoryService.ts";
import * as GitHistoryHttp from "./http.ts";

const COMMIT_SHA = "a".repeat(40);

const layerService = Layer.succeed(
  GitHistoryService.GitHistoryService,
  GitHistoryService.GitHistoryService.of({
    read: () =>
      Effect.succeed({
        commits: [
          {
            sha: COMMIT_SHA,
            subject: "A commit",
            author: "Tester",
            authoredAt: "2024-01-01T00:00:00+00:00",
          },
        ],
        hasMore: false,
        headSha: COMMIT_SHA,
      }),
  }),
);

const layerFailure = (reason: "branch_not_found" | "snapshot_not_found") =>
  Layer.succeed(
    GitHistoryService.GitHistoryService,
    GitHistoryService.GitHistoryService.of({
      read: () => Effect.fail(new GitHistoryService.GitHistoryError({ reason })),
    }),
  );

const serveWith = (serviceLayer: Layer.Layer<GitHistoryService.GitHistoryService>) =>
  Effect.gen(function* () {
    const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-git-history-http-",
    }).pipe(Layer.provide(layerNode));
    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(
        ServerSecretStore.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerNode)),
      ),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(layerConfig),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(layerNode),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(GitHistoryHttp.layer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(serviceLayer),
        Layer.provideMerge(layerAuth),
      ),
    );
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const client = Context.get(services, HttpClient.HttpClient);
    const tokenFor = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
      Effect.map(auth.issueSession({ scopes }), (session) => session.token);
    const post = (token: string, body: unknown) =>
      client
        .execute(
          HttpClientRequest.post(GitHistoryHttp.GIT_HISTORY_ROUTE).pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
            HttpClientRequest.bodyJsonUnsafe(body),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.text.pipe(
              Effect.map((text) => ({
                status: response.status,
                headers: response.headers,
                body: text.length === 0 ? null : JSON.parse(text),
              })),
            ),
          ),
        );
    return { tokenFor, post };
  });

const serve = () => serveWith(layerService);

describe("POST /api/git-history", () => {
  it.effect("requires an environment session with filesystem read scope", () =>
    Effect.gen(function* () {
      const server = yield* serve();
      const unauthorized = yield* server.post("not-a-token", { cwd: process.cwd() });
      assert.strictEqual(unauthorized.status, 401);

      const readOnly = yield* server.tokenFor([AuthSourceControlWriteScope]);
      const forbidden = yield* server.post(readOnly, { cwd: process.cwd() });
      assert.strictEqual(forbidden.status, 403);
      assert.strictEqual(forbidden.body.requiredPermission, AuthFilesystemReadScope);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("runs with filesystem read scope and returns the page contract", () =>
    Effect.gen(function* () {
      const server = yield* serve();
      const token = yield* server.tokenFor([AuthFilesystemReadScope]);
      const response = yield* server.post(token, {
        cwd: process.cwd(),
        branch: "main",
        search: "commit",
        offset: 0,
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers["cache-control"], "no-store");
      assert.deepStrictEqual(response.body, {
        commits: [
          {
            sha: "a".repeat(40),
            subject: "A commit",
            author: "Tester",
            authoredAt: "2024-01-01T00:00:00+00:00",
          },
        ],
        hasMore: false,
        headSha: COMMIT_SHA,
      });

      const snapshot = yield* server.post(token, {
        cwd: process.cwd(),
        headSha: "b".repeat(40),
      });
      assert.strictEqual(snapshot.status, 200);

      const invalidHeadSha = yield* server.post(token, {
        cwd: process.cwd(),
        headSha: "b".repeat(39),
      });
      assert.strictEqual(invalidHeadSha.status, 400);

      const tooLarge = yield* server.post(token, { cwd: "x".repeat(20_000) });
      assert.strictEqual(tooLarge.status, 413);

      const invalid = yield* server.post(token, { cwd: "", offset: -1 });
      assert.strictEqual(invalid.status, 400);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns 409 when a selected ref or page snapshot was deleted", () =>
    Effect.gen(function* () {
      const branchServer = yield* serveWith(layerFailure("branch_not_found"));
      const branchToken = yield* branchServer.tokenFor([AuthFilesystemReadScope]);
      const branch = yield* branchServer.post(branchToken, { cwd: process.cwd() });
      assert.strictEqual(branch.status, 409);
      assert.strictEqual(branch.body.error, "branch_not_found");

      const snapshotServer = yield* serveWith(layerFailure("snapshot_not_found"));
      const snapshotToken = yield* snapshotServer.tokenFor([AuthFilesystemReadScope]);
      const snapshot = yield* snapshotServer.post(snapshotToken, {
        cwd: process.cwd(),
        headSha: "c".repeat(40),
      });
      assert.strictEqual(snapshot.status, 409);
      assert.strictEqual(snapshot.body.error, "snapshot_not_found");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
