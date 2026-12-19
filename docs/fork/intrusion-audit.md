# Fork intrusion audit

How far this fork reaches into upstream code, what each edit buys, and how to carry it across a
new release. Base: upstream `v0.1.17`. Branch: `custom/v0.1.17-peer-auto-connect-proxy`.

Every number below was measured, not estimated:

- `git diff --numstat v0.1.17` — every tracked file that differs from the tag: the 20 upstream
  files the fork edits, plus 40 tracked fork files.
- `git ls-files --others --exclude-standard` — `apps/web/src/extensions/HubSshMcpSync.tsx`, the
  one fork file newer than the last commit.

Both were taken on this tree, which carries the fork commits described in section 4 including the
Hub/SSH panel rework, the SSH broker module move and the fork catalog. Re-run them with the
commands in section 5 after any change to the fork surface.

## 1. Overview

| Layer                 | Files | Lines added | Lines removed |
| --------------------- | ----- | ----------- | ------------- |
| Upstream files edited | 20    | 144         | 20            |
| Fork files added      | 41    | 14.7k       | 0             |

The whole fork fits in four numbers:

- **0 database migrations.** The migration head is upstream's, so a data directory opens in this
  build and in the official one without a conversion step.
- **0 lockfile changes.** No `pnpm-lock.yaml` entry differs from `v0.1.17`; the SSH broker and the
  takeover scripts run on Node built-ins and packages the repo already depends on.
- **0 rewrites.** The largest upstream edit is +30 lines and it is a test file
  (`stories/EnvironmentHttpAuth.story.ts`); the largest production edit is `ChatComposer.tsx` at
  +17, and 16 of the 20 upstream files take +9 lines or fewer.
- **0 forks of upstream logic.** Every behaviour the fork adds lives in a new file under
  `apps/web/src/extensions/`, `apps/server/src/peer/`, `packages/shared/src/proxyBasePath.ts`,
  `packages/client-runtime/src/rpc/originCredentials.ts` or `scripts/`. Upstream files only gain the
  call that reaches those files.

Where an edit could not be avoided, section 2 says why, and section 3 lists everything that is
100% external.

## 2. Upstream files, edit by edit

`Δ` is `git diff --numstat v0.1.17` for that file. Risk is the chance of a conflict, or of a silent
behavioural break, on the next upstream rebase.

| File                                                           | Δ      | What the edit does                                                                                                                                                                                       | Why it cannot be moved out                                                                                                                                                       | Risk   | What to keep                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts` | +30 −0 | Adds the cross-origin cookie story: the page origin is pinned to `CURRENT_ORIGIN` and a `session` fetch of `DIRECT_ORIGIN` must carry `credentials: "omit"`.                                             | The case exercises `withEnvironmentRequestInit` through the real runtime, whose harness is upstream's story file now that the old mock-soup suite is gone.                       | Low    | The added story; upstream's own stories stay untouched. When upstream reshapes the auth stories, carry the case into the new shape rather than dropping it.                                                                                                             |
| `apps/web/src/components/chat/ChatComposer.tsx`                | +17 −0 | Mounts `SshHostQuickInsert` (2 lines) and adds the `item.type === "ssh-host"` branch beside the `environment` branch (15 lines).                                                                         | `onSelectComposerItem` is a closure inside the component that switches on the item union. The union's handling cannot be registered from another module.                         | Medium | The mount, and the branch that calls `formatSshHostMentionReplacement` and then the same `extendReplacementRangeForTrailingSpace` + `applyPromptReplacement` + `setComposerHighlightedItemId(null)` sequence the other branches use.                                    |
| `packages/client-runtime/src/state/environmentHttpAuth.ts`     | +17 −3 | `withEnvironmentRequestInit` takes its credentials from `environmentRequestCredentials` instead of forcing `include`.                                                                                    | Same choke point for the authenticated retry path.                                                                                                                               | Low    | The `environmentRequestCredentials` call.                                                                                                                                                                                                                               |
| `packages/client-runtime/src/environment/descriptor.ts`        | +13 −2 | The descriptor fetch provides its own `FetchHttpClient.RequestInit` credentials: the runtime-wide default follows the primary environment's origin, so a cross-origin machine has to state its own rule. | The descriptor is fetched by its own function, outside the RPC wrapper.                                                                                                          | Low    | The `environmentRequestCredentials` call and the `FetchHttpClient.RequestInit` service, applied before `hedgeIdempotentRequest` so a hedged retry carries the same credentials. Missing it fails with `Transport error (GET http://<peer>/.well-known/t3/environment)`. |
| `apps/server/src/server.ts`                                    | +9 −1  | Builds the `node:http` server through `createHttpServer()` so `attachPeerReverseProxy` sees every request, and registers `registerPeerReverseProxyRuntime` in the route layer.                           | The proxy answers raw Node requests before Effect's handlers. Upstream offers no seam between `NodeHttp.createServer()` and `NodeHttpServer.layer`, and none in the route merge. | Medium | The `createHttpServer` wrapper, the `peerReverseProxy` bridge, and the `registerPeerReverseProxyRuntime` entry. If upstream reshapes the server construction, re-attach in the same position and confirm `/proxy/env/*` still answers before Effect.                    |
| `packages/client-runtime/src/state/assetUrlMinter.ts`          | +9 −0  | Asset URLs join under the base path.                                                                                                                                                                     | The asset URL is built here and nowhere else; upstream moved `resolveAssetUrl` out of `state/assets.ts`, which now re-exports it.                                                | Low    | The `joinBasePathname` call.                                                                                                                                                                                                                                            |
| `apps/web/src/components/chat/useComposerMenuItems.ts`         | +8 −0  | Calls `useSshComposerHosts(isPathTrigger)` and spreads `matchComposerSshHostItems(...)` after the environment matches.                                                                                   | The `@` list is built inline in one function; there is no list-extension point.                                                                                                  | Low    | The hook call and the spread, still gated on `questionAttachmentTarget === null` like the environment entries.                                                                                                                                                          |
| `apps/web/src/components/chat/ComposerCommandMenu.tsx`         | +7 −1  | Appends the `SshHostComposerCommandItem` member to `ComposerCommandItem` and renders `SshHostMenuIcon` for it.                                                                                           | The row renderer switches on `item.type`, and the union lives in this file.                                                                                                      | Low    | The union member and the one icon line. The icon itself lives in the extension module.                                                                                                                                                                                  |
| `apps/web/src/i18n/initializeI18n.ts`                          | +7 −3  | `loadTranslations` merges the fork's `zh` catalog from `extensions/i18n/loadForkTranslations.ts` over upstream's chunk, and answers `en` from the fork catalog too.                                      | The loader is registered here, inside `initializeGT`; there is no locale hook to extend it from another module.                                                                  | Low    | The `loadForkTranslations` call and the merge. If upstream reshapes `loadTranslations`, keep the fork catalog spread over the upstream chunk so `zh` keeps both halves.                                                                                                 |
| `packages/shared/package.json`                                 | +4 −0  | Declares the `./proxyBasePath` export.                                                                                                                                                                   | A subpath import needs an explicit export entry.                                                                                                                                 | Low    | The export, and its `types`/`default` pair.                                                                                                                                                                                                                             |
| `packages/shared/src/remote.ts`                                | +4 −3  | `normalizeRemoteBaseUrl` keeps the base path instead of collapsing to `/`.                                                                                                                               | The normaliser is the only place that rewrites a remote URL; a wrapper would have to be called by it anyway.                                                                     | Low    | The `normalizeBasePathname` call. Losing it makes a proxied pairing drop `/proxy/env/<id>`.                                                                                                                                                                             |
| `apps/server/src/peer/PeerLinks.ts`                            | +3 −1  | Adds `allowsPrivateHttpPeerLink(hostname)` to the plain-HTTP allowlist in `peerOrigin`.                                                                                                                  | The guard is a private closure; there is no policy hook. The predicate needs the proxy flag, which only exists in the fork module.                                               | Low    | The single extra term. Everything else in `peerOrigin` stays upstream.                                                                                                                                                                                                  |
| `packages/client-runtime/src/environment/endpoint.ts`          | +3 −1  | Environment endpoint URLs join under the base path.                                                                                                                                                      | Same single-call-site reason.                                                                                                                                                    | Low    | The `joinBasePathname` call.                                                                                                                                                                                                                                            |
| `packages/shared/src/advertisedEndpoint.ts`                    | +3 −1  | Advertised endpoints are joined under the base path.                                                                                                                                                     | Same.                                                                                                                                                                            | Low    | The `joinBasePathname` call.                                                                                                                                                                                                                                            |
| `apps/web/src/components/settings/LabsSettingsPanel.tsx`       | +2 −0  | Mounts `HubExtensionsSettingsSection` at the end of the Labs page, so Hub profile sync and the SSH broker settings sit under `Settings → Labs`.                                                          | The page's section list is inline.                                                                                                                                               | Low    | The mount. The section renders nothing unless the page is served by a Hub, so the Labs page is unchanged on a standalone install.                                                                                                                                       |
| `apps/web/src/routes/__root.tsx`                               | +2 −0  | One import and one mount: `{primaryEnvironmentAuthenticated ? <HubRootExtensions /> : null}`.                                                                                                            | The root route is upstream's tree root; there is no plugin slot for a route-level host component.                                                                                | Low    | Both lines. The gating stays identical to what was mounted before, so nothing renders on a non-authenticated page.                                                                                                                                                      |
| `packages/client-runtime/src/authorization/remote.ts`          | +2 −3  | The RPC socket keeps the prefix and appends `/ws`.                                                                                                                                                       | The socket URL is built here and nowhere else.                                                                                                                                   | Low    | The `joinWsPathname` call.                                                                                                                                                                                                                                              |
| `packages/client-runtime/src/rpc/http.ts`                      | +2 −1  | `remoteApiBaseUrl` keeps the base path — `url.pathname = normalizeBasePathname(url.pathname)` instead of `/`.                                                                                            | The RPC base URL is computed here; a wrapper would have to be called by it anyway.                                                                                               | Low    | The `normalizeBasePathname` call. Losing it resets every RPC call to `/` and a proxied page loses `/proxy/env/<id>`.                                                                                                                                                    |
| `docs/README.md`                                               | +1 −0  | Adds the fork docs to the docs index.                                                                                                                                                                    | Prose.                                                                                                                                                                           | Low    | The nav line.                                                                                                                                                                                                                                                           |
| `package.json`                                                 | +1 −0  | Adds the `publish:npm-fork` script alias.                                                                                                                                                                | Root scripts are a flat object.                                                                                                                                                  | Low    | The one line.                                                                                                                                                                                                                                                           |

Three files the fork used to edit are back to upstream's own copy, which is why they are absent from
the table: `packages/client-runtime/src/rpc/http.test.ts`, because the credentials helper moved to
`originCredentials.ts` and its test went with it; `packages/client-runtime/src/state/assets.ts`,
because upstream moved `resolveAssetUrl` into `assetUrlMinter.ts` and the edit moved with it; and
the settings page that used to host the Hub section, because that mount moved to
`LabsSettingsPanel.tsx` on the Labs page.

No other file that exists in `v0.1.17` under `apps/`, `packages/`, `scripts/` or the root
manifests differs from the tag.

## 3. 100% external files

These files are new and never edited by an upstream rebase. A conflict in one of them means the
rebase went wrong, not that upstream moved.

The numbers are `wc -l` on this tree, so a formatter that only reflows code moves them; section 2's
`Δ` is the contract, these are provenance.

**Server-side extensions** (`apps/server/src/peer/`)

- `PeerReverseProxy.ts` (537) — request parsing, peer-origin resolution with a 15 s cache, header
  rewriting, streamed bodies and WebSocket upgrades, plus the bridge that carries services into the
  raw listener.
- `HubExtensions.ts` (1151) — the `/proxy/hub/profile` document with revisions and `409` conflicts,
  the `/proxy/hub/ssh/*` relay that holds the broker admin token, and the `/proxy/hub/ssh/mcp`
  passthrough that carries an agent's MCP call to the loopback broker.
- `PeerReverseProxy.test.ts` (376) and `HubExtensions.test.ts` (1104).
- `sshBroker/` (6 files, 2.4k lines) — the broker core the Hub's built-in broker runs in-process and
  the standalone `t3-ssh-broker` process loads from the same modules: `server.ts` (681),
  `policy.ts` (558), `executor.ts` (502), `store.ts` (393), `crypto.ts` (133), `types.ts` (95).

**Front-end extensions** (`apps/web/src/extensions/`)

- `HubRootExtensions.tsx` (17) — the single component `__root.tsx` mounts.
- `LinkedEnvironmentAutoConnector.tsx` (213) + `.test.ts` (115) — pairs with linked machines at full
  access through the proxy.
- `HubClientProfileSync.tsx` (251) — pushes and pulls the Hub profile while the page is open.
- `HubSshMcpSync.tsx` (187) — keeps a `t3-ssh` MCP server with the Hub's current token on every
  connected machine; it re-plans on each `environments` render and writes one machine per request,
  so a slow link never blocks the others and no machine is written twice.
- `hubProfileSync.ts` (1031) + `.test.ts` (888) — the pure half: the shared-settings whitelist, MCP
  sanitising, theme replay, revision bookkeeping, the per-machine sync bookmarks and the fetch
  wrappers.
- `HubExtensionsSettingsSection.tsx` (1661) — `Settings → Labs → Hub profile sync` and
  `Settings → Labs → SSH hosts` (the broker config, host editor, connection test and audit), including
  the host editor whose jump-host picker lists `label (id · user@host)` for every other saved host.
- `SshHostQuickInsert.tsx` (120) — the composer footer button that inserts `@ssh:<alias>`.
- `sshComposerMentions.tsx` (182) + `.test.ts` (156) — the `@` menu's SSH half: the shared host hook,
  the matcher, `@ssh:<id>` formatting and the menu icon.

**Fork translations** (`apps/web/src/extensions/i18n/`)

- `gt.fork.config.json` (14) — the `gt` template config: it scans `src/extensions/**` and writes
  `en.json` and `zh.json`. Upstream's own catalog under `apps/web/src/i18n/translations/` is not
  touched, so a rebase never merges generated strings.
- `en.json` (188) and `zh.json` (182) — the generated catalogs; `en.json` is the source text `gt`
  produces, `zh.json` carries the hand-written translation.
- `loadForkTranslations.ts` (12) — loads `zh.json` through `loadOptionalChunk` and answers `null`
  for every other locale.
- `forkTranslations.test.ts` (46) — the catalogs share one key set, every `zh` entry is non-empty
  and keeps its placeholders, and the loader answers `zh` only.

**Shared helpers** (`packages/shared/src/`)

- `proxyBasePath.ts` (41) — `extractProxyBasePath`, `normalizeBasePathname`, `joinBasePathname`,
  `joinWsPathname`. Four functions keep a `/proxy/env/<id>` prefix when a URL is rebuilt.
- `proxyBasePath.test.ts` (133).

**Client-runtime helper** (`packages/client-runtime/src/rpc/`)

- `originCredentials.ts` (21) — `environmentRequestCredentials`: `include` on the page's own origin,
  `omit` across origins, `undefined` outside a browser or on a non-http page. Two upstream files
  call it, and the rule itself lives only here.
- `originCredentials.test.ts` (27) — same origin, cross origin, no page origin, a non-http page and
  an unparseable URL.

**Standalone SSH broker** (`scripts/ssh-broker/`, 2 files, 1.0k lines)

`cli.ts` (141) and `broker.test.ts` (810). Both import the broker core from
`apps/server/src/peer/sshBroker/`, which is what the Hub's built-in broker runs in-process too. The
publish script bundles `cli.ts` — and the six modules it reaches — into `dist/t3-ssh-broker.mjs`.

**Packaging and takeover** (`scripts/`)

- `publish-npm-fork.ts` (624) — packs and publishes the fork under its own package name.
- `t3-proxy.sh` (477) — seeds a pinned runtime, writes the service unit, applies and upgrades it.
- `t3-cli.sh` (44) — the `t3` bin entry that execs the recorded runtime.
- `t3-proxy.test.ts` (422).

**Docs** (`docs/fork/`): `README.md`, `fork-changes.md`, `upstream-merge.md`, `ssh-broker.md` and this
file.

## 4. Upgrading to a new upstream release

The fork replays as five layers, one responsibility each, so the replay order is fixed and a
conflict names the layer that owns it:

1. **shared/client-runtime URL & origin credentials** — `packages/shared/src/proxyBasePath.ts` and
   its test, the `./proxyBasePath` export, every `join*` / `normalizeBasePathname` call site in
   `packages/shared` and `packages/client-runtime` (including `state/assetUrlMinter.ts` and the
   descriptor fetch), `rpc/originCredentials.ts` with its test, and the cross-origin story in
   `stories/EnvironmentHttpAuth.story.ts`.
2. **server peer proxy & hub extensions** — `apps/server/src/peer/PeerReverseProxy.ts` and its test,
   `HubExtensions.ts` and its test, the six broker modules under `apps/server/src/peer/sshBroker/`,
   the `PeerLinks.ts` allowlist term, and `server.ts`.
3. **web extensions & Labs UI & @ssh mentions** — everything under `apps/web/src/extensions/`, the
   `LabsSettingsPanel.tsx` mount, `__root.tsx`, the four composer call sites, and the
   `i18n/initializeI18n.ts` merge that loads the fork catalog beside upstream's.
4. **standalone t3-ssh-broker** — `scripts/ssh-broker/cli.ts` and its suite over the broker core in
   layer 2, which depends on none of the other layers. The publish script bundles it on its own.
5. **packaging, t3-proxy takeover & docs** — `scripts/publish-npm-fork.ts`, `scripts/t3-proxy.sh`,
   `scripts/t3-cli.sh`, `scripts/t3-proxy.test.ts`, `package.json`, `docs/README.md` and
   `docs/fork/`.

A file that fits two layers stays in the earlier one, so the replay is strictly additive. Nothing
but the fork commits should be on the branch when a release is cut; the development hashes quoted
in [fork-changes.md](fork-changes.md) are provenance, not a replay contract.

```bash
git fetch --tags upstream
git switch -c release/v0.1.18 custom/v0.1.17-peer-auto-connect-proxy
git rebase v0.1.18
```

Expect conflicts in this order:

1. `apps/server/src/server.ts` — the HTTP server is built one line under upstream's own
   `NodeHttp.createServer()`; keep the wrapper and the route-layer entry.
2. `apps/web/src/components/chat/ChatComposer.tsx` — the `onSelectComposerItem` switch grows a
   branch; if upstream renamed a helper, rename it inside the branch too.
3. The `packages/*` URL builders — apply the same four `proxyBasePath` calls wherever upstream moved
   the URL construction, including `state/assetUrlMinter.ts` and the descriptor fetch's
   `FetchHttpClient.RequestInit` before the hedge. A clean rebase that drops one of them is worse
   than a conflict: pairing through a hub fails at runtime with no build error.

Then check, in this order:

- `git diff --numstat v0.1.17` lists the 20 files in section 2 with the same counts, plus the fork
  files in section 3. A path in neither list means the rebase introduced a change that does not
  belong to the fork.
- `git status --porcelain` has no `??` entry under `apps/`, `packages/` or `scripts/` before the
  release branch is cut.
- `apps/web/src/routes/__root.tsx` still differs by exactly +2 lines.
- The fork's ten test files pass, along with the two upstream files it extends:

```bash
pnpm exec vp test run \
  apps/web/src/extensions/i18n/forkTranslations.test.ts \
  apps/web/src/extensions/sshComposerMentions.test.ts \
  apps/web/src/extensions/hubProfileSync.test.ts \
  apps/web/src/extensions/LinkedEnvironmentAutoConnector.test.ts \
  apps/server/src/peer/HubExtensions.test.ts \
  apps/server/src/peer/PeerReverseProxy.test.ts \
  scripts/ssh-broker/broker.test.ts \
  scripts/t3-proxy.test.ts \
  packages/shared/src/proxyBasePath.test.ts \
  packages/client-runtime/src/rpc/originCredentials.test.ts \
  packages/client-runtime/src/rpc/http.test.ts \
  packages/client-runtime/stories/EnvironmentHttpAuth.story.ts
```

`rpc/http.test.ts` is upstream's own copy again; it stays in the list because `http.ts` still owns
the URL helper it exercises.

- Lint and typecheck the files the fork adds:

```bash
pnpm exec effect-tsgo vp lint \
  apps/server/src/peer/PeerReverseProxy.ts \
  apps/server/src/peer/HubExtensions.ts \
  apps/server/src/peer/sshBroker \
  apps/web/src/extensions/HubRootExtensions.tsx \
  apps/web/src/extensions/HubExtensionsSettingsSection.tsx \
  apps/web/src/extensions/HubClientProfileSync.tsx \
  apps/web/src/extensions/HubSshMcpSync.tsx \
  apps/web/src/extensions/hubProfileSync.ts \
  apps/web/src/extensions/SshHostQuickInsert.tsx \
  apps/web/src/extensions/sshComposerMentions.tsx \
  packages/shared/src/proxyBasePath.ts \
  packages/client-runtime/src/rpc/originCredentials.ts
node scripts/node_modules/typescript-legacy/bin/tsc -p apps/web/tsconfig.json --noEmit
```

- The migration head still equals upstream's, so a rollback to the official build opens the same
  data directory.

Build, publish and roll out with a suffixed version:

```bash
APP_VERSION=0.1.18-proxy.1 pnpm exec vp run --filter t3 build
node scripts/publish-npm-fork.ts --package @ahzknarf/t3code --version 0.1.18-proxy.1
t3-proxy --upgrade
```

A plain `0.1.18` would collide with the official `runtime/versions/0.1.18` directory and overwrite
the binary a rollback needs. See [upstream-merge.md](upstream-merge.md) for the per-file merge notes
and [fork-changes.md](fork-changes.md) for what the fork does.

## 5. Keeping this document honest

Re-run both commands after any change to the fork surface, and reconcile the result with sections 2
and 3:

```bash
git diff --numstat v0.1.17
git ls-files --others --exclude-standard
```

A path in the first output that is an upstream file and is missing from section 2 is either an
undocumented edit or an upstream change that leaked in during a rebase. A path in either output
that is missing from section 3 is a new fork file the audit has not caught up with. Both are worth
a look before the next release.
