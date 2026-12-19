# Merging an upstream release into this fork

The fork is a rebase-friendly branch: the fork commits sit on top of a release tag, the upstream
files they touch are small edits rather than rewrites, and there are no schema changes. Merging a
new release is a rebase plus a rebuild.

## One-time setup

```bash
git remote add upstream https://github.com/pingdotgg/t3code.git   # origin is the fork
git fetch --tags upstream
```

## Each release

```bash
git fetch --tags upstream
git rebase v0.1.18                      # the fork commits replay onto the new tag
```

Resolve conflicts, then verify before building:

```bash
vp run check:changed v0.1.18            # typecheck, lint, tests for the touched packages
```

Build and publish with an explicit version, never the plain upstream one:

```bash
APP_VERSION=0.1.18-proxy.1 pnpm exec vp run --filter t3 build
NO_COLOR=1 node apps/server/dist/bin.mjs --version          # t3 v0.1.18-proxy.1
node scripts/publish-npm-fork.ts --package @ahzknarf/t3code --version 0.1.18-proxy.1
```

Then upgrade the hosts, which installs the new build and re-runs the takeover in one step:

```bash
t3-proxy --upgrade
```

## Conflict hotspots

These are the files the fork edits; everything else should replay cleanly.

Per-file line counts, why each edit cannot be externalised, and the conflict risk it carries:
[intrusion-audit.md](intrusion-audit.md). That table is the authority — an upstream file the rebase
touches that is not in it means the rebase introduced a change the fork does not own.

The translation catalogs are generated, never hand-merged: `apps/web/src/extensions/i18n/` is the
only place the fork's extension strings live, and `gt.fork.config.json` there is the template
config. Upstream's `apps/web/src/i18n/translations/*.json` stays untouched, so a rebase can take it
whole. After the rebase, regenerate and translate new keys by hand:

```bash
cd apps/web
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check
```

| File                                                                                                                       | What to preserve                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/server.ts`                                                                                                | `createHttpServer()` wrapping `NodeHttp.createServer()` with `attachPeerReverseProxy`, and the `registerPeerReverseProxyRuntime` entry in the route layer. If upstream changes how the HTTP server is built or where middleware is applied, re-check that `/proxy/env/*` is answered before Effect's handlers and that upgrades still stream. |
| `apps/server/src/peer/PeerLinks.ts`                                                                                        | The `allowsPrivateHttpPeerLink(hostname)` term in `peerOrigin`'s plain-HTTP guard.                                                                                                                                                                                                                                                            |
| `packages/shared/package.json`                                                                                             | The `./proxyBasePath` export entry.                                                                                                                                                                                                                                                                                                           |
| `packages/shared/src/remote.ts`, `advertisedEndpoint.ts`                                                                   | The `normalizeBasePathname` / `joinBasePathname` calls. Losing these silently resets proxied URLs to `/` and breaks pairing through a hub.                                                                                                                                                                                                    |
| `packages/client-runtime/src/environment/endpoint.ts`, `authorization/remote.ts`, `rpc/http.ts`, `state/assetUrlMinter.ts` | Same helpers. If upstream moves these call sites, move the `join*` calls with them.                                                                                                                                                                                                                                                           |
| `packages/client-runtime/src/environment/descriptor.ts`, `state/environmentHttpAuth.ts`                                    | The `environmentRequestCredentials` call (from `rpc/originCredentials.ts`) on the descriptor fetch and in `withEnvironmentRequestInit`. Dropping it restores `credentials: "include"` across origins, which an `Access-Control-Allow-Origin: *` response refuses.                                                                             |
| `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts`                                                             | The cross-origin cookie case: a page origin pinned to `CURRENT_ORIGIN`, a fetch of `DIRECT_ORIGIN`, and `fetchCredentials: "omit"`. Upstream replaced the old mock-soup suite with stories once already; carry the case into whatever shape the auth stories take next.                                                                       |
| `apps/web/src/routes/__root.tsx`                                                                                           | Exactly one import and one mount, `{primaryEnvironmentAuthenticated ? <HubRootExtensions /> : null}` (+2 lines). Everything Hub-only lives in `extensions/HubRootExtensions.tsx`; keep the `primaryEnvironmentAuthenticated` gate so nothing mounts on an unauthenticated page.                                                               |
| `apps/web/src/components/settings/LabsSettingsPanel.tsx`                                                                   | The `HubExtensionsSettingsSection` mount at the end of the Labs page: the Hub-only profile-sync and SSH-broker settings (`Settings → Labs`), which render nothing when the page is not served by a Hub.                                                                                                                                       |
| `apps/web/src/components/chat/ChatComposer.tsx`                                                                            | The `SshHostQuickInsert` mount in the footer controls, and the `item.type === "ssh-host"` branch beside `environment`: it replaces the trigger with `formatSshHostMentionReplacement(item.hostId)`, keeping the same `extendReplacementRangeForTrailingSpace` + `applyPromptReplacement` + `setComposerHighlightedItemId(null)` sequence.     |
| `apps/web/src/components/chat/ComposerCommandMenu.tsx`                                                                     | The `SshHostComposerCommandItem` union member and the `ssh-host` row in the icon switch. The icon itself is `SshHostMenuIcon` from the extension module.                                                                                                                                                                                      |
| `apps/web/src/components/chat/useComposerMenuItems.ts`                                                                     | `useSshComposerHosts(isPathTrigger)` and the `matchComposerSshHostItems(...)` spread after the environment matches, still gated on `questionAttachmentTarget === null`.                                                                                                                                                                       |
| `apps/web/src/i18n/initializeI18n.ts`                                                                                      | The `loadForkTranslations` import and the merge in `loadTranslations`: the fork catalog is spread over upstream's chunk for `zh`, and `en` returns the fork catalog as its source text (`+7 −3`). If upstream reshapes the loader, keep the merge so `zh` keeps both halves.                                                                  |

## Checklist after the rebase

- [ ] `git log --oneline v0.1.18..HEAD` shows exactly the five fork commits listed in
      [intrusion-audit.md](intrusion-audit.md#4-upgrading-to-a-new-upstream-release), and nothing else.
- [ ] `docs/fork/fork-changes.md` still describes the code: file names and environment variables match.
- [ ] `git diff --numstat v0.1.17` matches the table in [intrusion-audit.md](intrusion-audit.md) file
      for file, and `git status --porcelain` shows no uncommitted fork file before the release branch
      is cut.
- [ ] `(cd apps/web && ./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check)`
      exits 0, and `git diff -- apps/web/src/i18n/translations` is empty.
- [ ] The built package still exposes every tool: `npm pack --dry-run` lists `dist/t3-cli.sh`,
      `dist/t3-proxy.sh` and `dist/t3-ssh-broker.mjs`, `bin` keeps `t3`, `t3-proxy` and
      `t3-ssh-broker`, and `node dist/t3-ssh-broker.mjs --help` prints
      `Usage: t3-ssh-broker [options]` before exiting 0.
- [ ] `pnpm exec vp test run scripts/t3-proxy.test.ts scripts/ssh-broker/broker.test.ts` passes:
      the takeover, the `t3` bin entry and the uninstall against a temp `HOME`, plus the broker's
      encryption, policy, jump-chain plans and HTTP surface.
- [ ] `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:<port>/proxy/env/_enabled` answers once
      `T3CODE_PEER_PROXY=1` is set.
- [ ] A linked environment still pairs through the hub, and its terminal streams over the WebSocket.
- [ ] `/proxy/hub/profile` answers with a revision, and `/proxy/hub/ssh/health` reports the broker
      version once a broker is configured in `Settings → Labs → SSH hosts`.
- [ ] With the built-in broker on, `/proxy/hub/ssh/mcp-provision` answers `serverName: "t3-ssh"`
      with a token and fingerprint, `/proxy/hub/ssh/rotate-mcp-token` answers a new fingerprint,
      and a connected machine receives the `t3-ssh` server without a profile push.
- [ ] The version carries a `-proxy.N` suffix. Publishing a plain `0.1.18` would collide with the
      official `runtime/versions/0.1.18` directory and overwrite the binary a rollback needs.
- [ ] The database migration head matches upstream, so a rollback to the official build still opens
      the data directory.
