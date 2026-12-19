# Fork changes against upstream

Base: upstream `v0.1.17`. Branch: `fork/v0.1.17`. The surface is
mostly new files: the peer reverse proxy, the URL helpers that keep its base path, the Hub's profile
sync and SSH extensions, and the standalone SSH broker. Outside them, every upstream file is an edit
of a few lines. Nothing changes the database schema: the migration head is upstream's, so a data
directory moves between this build and the official one unchanged.

Every file the fork edits, its exact line counts, why the edit cannot be externalised, and the
conflict risk it carries on a rebase: [intrusion-audit.md](intrusion-audit.md).

The branch lands as five commits, one responsibility each — URL helpers and origin credentials, the
server proxy and Hub extensions, the web extensions and Labs UI, the standalone broker, then
packaging and docs — so a rebase replays them in that order. Section 4 of
[intrusion-audit.md](intrusion-audit.md#4-upgrading-to-a-new-upstream-release) lists what each
commit holds.

## What it adds

**1. A peer reverse proxy on the hub**

A hub that has linked other environments now serves them through itself at
`/proxy/env/<environmentId>/*`. The proxy answers raw Node requests before Effect's handlers, so
streamed bodies and WebSocket upgrades pass through untouched; hub-only request headers (cookie,
host, connection framing) are dropped, and the peer keeps its own credentials.

- `apps/server/src/peer/PeerReverseProxy.ts` (new, 527 lines): request parsing, peer origin
  resolution with a 15 s cache, header rewriting, streaming and upgrade handling, plus the bridge
  that carries services into the raw listener.
- `apps/server/src/server.ts`: attaches the proxy to the `node:http` server created for
  `NodeHttpServer`, and registers its runtime next to the route layer.
- `/proxy/env/_enabled` answers whether a hub serves linked environments, so the web client can
  probe before it tries to pair.

Opt-in: `T3CODE_PEER_PROXY=1` (or `true`) enables it (`isPeerReverseProxyEnabled`).

**2. Web auto-connect to linked environments**

`apps/web/src/extensions/LinkedEnvironmentAutoConnector.tsx` (new): when the hub answers the probe
and offers links at full access, the browser pairs with each candidate over the proxy on its own. A
machine already on screen, a link at lower access, and an id this session already tried are all
skipped. Mounted through `extensions/HubRootExtensions.tsx`, which `apps/web/src/routes/__root.tsx`
mounts with one import and one element (`+2` lines against upstream).

**3. Proxy base paths in URL helpers**

`packages/shared/src/proxyBasePath.ts` (new) exports `extractProxyBasePath`, `normalizeBasePathname`,
`joinBasePathname` and `joinWsPathname`. They keep a `/proxy/env/<id>` prefix when a URL is rebuilt
instead of resetting it to `/`:

- `packages/client-runtime/src/environment/endpoint.ts`: endpoint URLs join under the base path.
- `packages/client-runtime/src/authorization/remote.ts`: the RPC socket keeps the prefix and
  appends `/ws`.
- `packages/client-runtime/src/rpc/http.ts`, `state/assetUrlMinter.ts`, `packages/shared/src/advertisedEndpoint.ts`:
  same treatment for HTTP calls, assets and advertised endpoints.
- `packages/shared/src/remote.ts`: `normalizeRemoteBaseUrl` keeps the prefix instead of collapsing
  to `/`, which is what made a proxied pairing lose its path.
- `packages/shared/package.json`: exports `./proxyBasePath`.

**4. Plain HTTP to private peers, only when the proxy is on**

`apps/server/src/peer/PeerLinks.ts` refused every non-loopback `http://` peer unless it was a
tailnet host. `allowsPrivateHttpPeerLink` now also admits private-network addresses, but only with
`T3CODE_PEER_PROXY=1` or `T3CODE_ALLOW_PRIVATE_HTTP_PEER_LINKS=1`. HTTPS rules are unchanged.

**5. Cross-origin requests follow the page's own origin**

A packaged server answers every origin with `Access-Control-Allow-Origin: *`, which a browser
refuses to hand to a credentialed caller. The web app forced `credentials: "include"` on every
request, so a hub page could never read a machine on another origin: it reported
`Transport error (GET http://<peer>:3773/.well-known/t3/environment)` even though `curl` got a 200.

`environmentRequestCredentials` (`packages/client-runtime/src/rpc/originCredentials.ts`, new) keeps
`include` on the page's own origin and sends `omit` across origins, and both
`withEnvironmentRequestInit` (`state/environmentHttpAuth.ts`) and the descriptor fetch
(`environment/descriptor.ts`) call it. A desktop renderer runs off a non-http scheme and is left
alone, so its own credential mode is unchanged.

This is what makes the two routes coexist: a proxied link stays same-origin and keeps its cookie
session, while a machine added by address works cross-origin, authenticated by its bearer or DPoP
credential instead of a cookie.

**6. Hub profile sync, on the Hub and in the browser**

A Hub can hold one profile of the settings every browser signed in to it should share. It is owned
by the server, not by a thread: `apps/server/src/peer/HubExtensions.ts` (new) serves it at
`/proxy/hub/profile` — `GET` returns the document plus an `exists` flag, `PUT` bumps `revision`
and answers `409` with the current profile when `expectedRevision` is stale. Requests go through
`PeerReverseProxy`, so a proxied browser keeps its cookie session.

`apps/web/src/extensions/HubClientProfileSync.tsx` (new) keeps the open page in step with it while
`autoSync` is on: a local edit to client settings, theme keys or the shared `ServerSettings` slice
wait for a 1.2 s pause and then push; a pull applies the profile when the Hub's `revision` is newer,
and re-records the fingerprint on a reload so the page does not echo back what it just applied.
A `409` re-sends the whole local payload over the newer revision in one step.

- `extensions/hubProfileSync.ts` (new) holds the pure parts: the shared `ServerSettings` whitelist
  and its local-only complement, `mcpServers` sanitising (secrets never sync, and `t3-ssh`
  never syncs at all), theme-key replay as
  `StorageEvent`s so `useTheme` reacts, revision bookkeeping in `localStorage`, and the `fetch`
  wrappers for the profile and the SSH routes.
- The whitelist carries all 67 settings two machines can share — models and the preferences that
  pick them, runtime and agent behaviour, sidebar settle and snooze, compaction, Labs switches,
  worktrees, branch naming, source control, review guides, background activity, speech preferences,
  usage history and the tools every machine installs — plus the seven theme keys for appearance,
  halves, custom themes, typography and per-environment themes. Its local-only complement holds the
  other 36 `ServerSettings` keys. `hubProfileSync.test.ts` fails unless the two lists are disjoint
  and partition `ServerSettings.fields` exactly, so an upstream release that adds a setting cannot
  silently fall outside the sync.
- Values cross the Hub as canonical JSON through `ClientServerSettingsPatch`: `Duration` instances
  (`backgroundActivity.overrides` intervals) encode to milliseconds instead of stringifying as
  `{}`, a `null` `favorites` or `providerModelPreferences` map is dropped rather than sent (the
  patch schema rejects it), and a field this build cannot encode or decode is skipped on its own
  instead of failing the whole profile. `sharedSettingsMatch` compares that encoded form, so a
  `Duration` and the millisecond number the Hub stored for it never look like a change and
  re-push forever.
- Shared server settings are applied per connected environment, and only where the session holds
  the scopes the patch needs; model selections whose provider instance the target machine does not
  have are dropped (all six selection fields), and an MCP server the machine already runs keeps
  its own secrets.
- `extensions/HubExtensionsSettingsSection.tsx` (new) is `Settings → Labs → Hub profile sync`: the
  automatic-sync toggle, push/pull, and "sync shared server settings to all machines".

**7. SSH broker and its settings panel**

`scripts/ssh-broker/` (new, eight files) is a standalone HTTP MCP server for agents, sharing no code
with the app: `cli.ts` parses the flags, `server.ts` is the `node:http` MCP and admin surface,
`store.ts` keeps encrypted host records, `crypto.ts` is AES-256-GCM plus atomic writes,
`policy.ts` decides what a host permits, `executor.ts` builds the OpenSSH invocation. The publish
script bundles `cli.ts` into `dist/t3-ssh-broker.mjs`, so the npm package installs it as the
`t3-ssh-broker` bin.

- Two tokens: `/mcp` for agents, `/admin/*` for the Hub, neither accepted on the other route.
- Hosts authenticate with a password or a private key (optional passphrase) and chain through
  `jumpHostId`; every hop gets its own `SSH_ASKPASS` helper and `ProxyCommand` script in a temp
  directory, so nothing secret reaches a command line or the process table.
- Permission modes: `read-only` (inspection allowlist, no substitution or redirection),
  `standard` (blocked list for destructive commands) and `full` (host patterns only).
  `ssh_write_file` is read-only-refused, and in `standard` also refuses `authorized_keys`,
  `/etc/sudoers*`, `/etc/shadow` and `/etc/ssh/sshd_config`.
- Output is redacted for PEM keys, stored secrets and credential-token shapes, truncated at the
  call's byte budget, and every decision lands in `audit.jsonl`.
- Hub side: `HubExtensions.ts` relays `/proxy/hub/ssh/{config,health,hosts,audit}` to the broker's
  `/admin/*` with the admin token from `hub-ssh-broker.json`, so the browser never holds it, and
  `POST /proxy/hub/ssh/mcp` forwards an MCP call from any machine to the loopback broker's
  `/mcp` with the caller's own MCP token, so no port is ever exposed;
  `extensions/HubExtensionsSettingsSection.tsx` is `Settings → Labs → SSH hosts` (broker config,
  health, host CRUD, connection test, audit), and `extensions/SshHostQuickInsert.tsx` inserts
  `@ssh:<alias>` from the composer.
- `POST /proxy/hub/ssh/hosts/test` opens one connection with a host draft the Hub has not saved
  (`testSshHostDraft`), so a wrong key, port or host-key policy fails before anything is stored.
  A new host is saved only after that probe succeeds; a failure keeps the dialog open with the
  broker's full diagnostic, its `[t3-ssh hint]` included, and offers `Save anyway` for a machine
  that is simply offline. Editing keeps `Test connection` and `Save host` separate, so a draft can
  be tested before it replaces the saved credentials.
- `Test all` on the hosts list walks the saved hosts four at a time, marks each row `Testing…`,
  then leaves a green `Connected · <n> ms` or a red `Connection failed` with the broker's error
  under the row, and finishes with one summary toast.

The panel's MCP endpoint defaults to the page's own origin plus `/proxy/hub/ssh/mcp`, with a
`Use Hub URL` button to restore it, so a PVE, WSL or Mac agent adds one URL and the broker's MCP
token and no network work at all.

**7b. Built-in SSH broker and automatic `t3-ssh` registration**

The broker is part of the Hub by default (`mode: "builtin"`): no separate process and no admin
token to paste. `Settings → Labs → SSH hosts` opens with the broker running, the host count and
the MCP endpoint; `Add host` is enabled immediately, the automatic-registration switch keeps
every connected machine supplied, and a per-machine summary with a
`Sync to all connected machines` action force-repairs machines that were linked before this
option existed. The `external` mode keeps the separate `t3-ssh-broker` process, with its URL,
admin token, auto-detect and endpoint fields folded under `Connection and advanced settings`.

- `GET /proxy/hub/ssh/mcp-provision` answers `serverName: "t3-ssh"`, the MCP endpoint, the MCP
  token, a 12-character `tokenFingerprint` and `autoProvisionMcp`; when it cannot,
  `available: false` with `disabled`, `not-configured` or `mcp-token-unavailable`.
- `POST /proxy/hub/ssh/rotate-mcp-token` replaces the token and answers its new fingerprint.
- `extensions/HubSshMcpSync.tsx` (new) is mounted beside `HubClientProfileSync` and keeps each
  connected machine on the current token. It waits for `connected` and the first settings
  snapshot, plans with `planSshMcpProvisionPatch`, skips machines the session cannot write, and
  stores only `{url, tokenFingerprint}` per environment under `t3code:hub-ssh-mcp-sync:v1`. The
  token stays in memory. A failed machine is retried when it reconnects or the config changes;
  a successful write keeps its `enabled` flag and custom headers, and a same-name stdio server is
  left alone.
- `t3-ssh` is excluded from `sanitizeMcpServersForSync` and from
  `filterHubServerPatchForEnvironment`, so the shared profile never carries a headerless copy and
  the profile sync neither sees the write nor trips over it (no extra push, no 409, no overwrite
  of the secret header).

Deployment, tokens and the agent skill template: [ssh-broker.md](ssh-broker.md).

**8. `@` SSH host mentions in the composer**

`@` lists the hosts the Hub's SSH broker manages, exactly as it lists threads and linked machines.
`@` alone shows every host, and `@prod`, `@ssh:prod` and `@ssh` all match. Choosing one replaces
the trigger with `@ssh:<hostId> `.

`extensions/sshComposerMentions.tsx` (new, 175 lines) holds the feature: `useSshComposerHosts` (one
module-level fetch, invalidated by `SSH_HOSTS_UPDATED_EVENT`, silent when the page is not a Hub),
`matchComposerSshHostItems` (an empty query lists all; prefix matches rank above containing ones;
id, label, host, username, tags and `ssh` are searched), `formatSshHostMentionReplacement` and
`SshHostMenuIcon`. Rows never carry credentials: the label is `label (@ssh:<id>)`, the description
is `SSH · [Jump: <label> ·] <mode> · user@host[:port]`, and no password, key, passphrase or key path
is read — `sshComposerMentions.test.ts` asserts it.

The upstream wiring is four call sites of a few lines each: a union member and an icon slot in
`ComposerCommandMenu.tsx` (+7 −1), the hook call and one spread in `useComposerMenuItems.ts` (+8),
the select branch in `ChatComposer.tsx` (+15), and a single `HubRootExtensions` mount in
`__root.tsx` (+2). In `Settings → Labs → SSH hosts`, the jump-host picker now shows
`label (id · user@host)`, so a host saved under a vague label is still identifiable.

**9. Fork translations, merged beside upstream's catalog**

The extension UI's strings are generated by `gt` into `apps/web/src/extensions/i18n/`
(`gt.fork.config.json` → `en.json`, `zh.json`), never into upstream's
`apps/web/src/i18n/translations/*.json`. One upstream file reads them:
`apps/web/src/i18n/initializeI18n.ts` (+7 −3) merges `loadForkTranslations(locale)` over the chunk
it already loaded, so `zh` gets upstream's strings plus the extension's, and `en` gets the fork
catalog as its source text.

Regenerate and verify from `apps/web`:

```bash
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json
./node_modules/.bin/gt generate -c src/extensions/i18n/gt.fork.config.json --check
```

After adding or changing a `gt` template in an extension file, re-run the first command, translate
the new keys in `zh.json` by hand, and keep both catalogs. `forkTranslations.test.ts` fails when
`zh.json` misses a key, leaves one empty or drops a placeholder; `--check` fails when `en.json` is
stale.

## Configuration added

| Variable                                          | Effect                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------- |
| `T3CODE_PEER_PROXY=1` / `true`                    | Serves `/proxy/env/<id>/*` and allows plain-HTTP private peer links. |
| `T3CODE_ALLOW_PRIVATE_HTTP_PEER_LINKS=1` / `true` | Allows plain-HTTP private peer links without enabling the proxy.     |

`t3-proxy` writes `T3CODE_PEER_PROXY=1` into `service.env` when the fork takes over the boot
service, so a service install gets the proxy without editing the unit.

## Tests added

- `apps/server/src/peer/PeerReverseProxy.test.ts` (376 lines): path parsing, header stripping,
  resolve caching, streamed bodies, upgrades, disabled-proxy behaviour.
- `packages/shared/src/proxyBasePath.test.ts` (133 lines).
- `apps/web/src/extensions/LinkedEnvironmentAutoConnector.test.ts` (115 lines): candidate selection.
- `packages/client-runtime/src/rpc/originCredentials.test.ts`: `environmentRequestCredentials` keeps
  `include` on the page's own origin and sends `omit` across origins.
- `packages/client-runtime/stories/EnvironmentHttpAuth.story.ts`: the same rule on
  `withEnvironmentRequestInit`, as a story over the real runtime.
- `scripts/t3-proxy.test.ts`: the takeover, the `t3` bin entry, the wrapper's environment defaults,
  the restart on a changed configuration and the uninstall, all in a temp `HOME`.
- `scripts/ssh-broker/broker.test.ts`: encryption at rest, secret sanitising, jump-chain plans,
  `/bin/sh` quoting, the policy modes, output redaction and the HTTP surface with both tokens.
- `apps/server/src/peer/HubExtensions.test.ts`: profile revisions and conflicts, the SSH relay,
  broker URL validation and the admin-token handling.
- `apps/web/src/extensions/hubProfileSync.test.ts`: the exhaustion guard that partitions
  `ServerSettings.fields` between the shared and local-only lists, the encode/decode round trip that
  every shared setting survives as a `ClientServerSettingsPatch` (Durations to milliseconds, null
  maps dropped, one unreadable field skipped alone), MCP-server sanitising, theme replay, the
  client-settings diff and revision bookkeeping.
- `apps/web/src/extensions/sshComposerMentions.test.ts`: the `@` listing, the `@`, `@ssh:` and
  `@ssh` query forms, prefix-over-contains ranking, the `@ssh:<id> ` replacement, and the absence
  of password, key or passphrase fields in every menu row.
- `apps/web/src/extensions/i18n/forkTranslations.test.ts`: the two catalogs share one key set, every
  `zh` entry is non-empty and keeps its placeholders, and the loader answers `zh` only.

## Fork-only tooling (not upstream behaviour)

`scripts/t3-proxy.sh` (shipped to npm as `t3-proxy`), `scripts/t3-cli.sh` (shipped as the `t3`
bin entry), `scripts/ssh-broker/` (bundled to `dist/t3-ssh-broker.mjs` and shipped as the
`t3-ssh-broker` bin entry), `scripts/publish-npm-fork.ts` and `docs/fork/`. These never run inside
the server; they only seed a pinned runtime, write the service unit, choose a runtime per
invocation, serve MCP over SSH and publish the package.

The takeover is kept in place without editing the service unit:

- `runtime/versions/<version>/t3` is a wrapper around the npm-installed `dist/bin.mjs`. It defaults
  `T3CODE_PEER_PROXY=1`, so every command that reaches it runs with the proxy on, while an explicit
  `T3CODE_PEER_PROXY=0` still wins. With a non-default `--base-dir` it defaults `T3CODE_HOME` to
  that directory the same way.
- `${XDG_CONFIG_HOME:-$HOME/.config}/t3-proxy/active-runtime` records that wrapper. npm's `t3`
  entry (`dist/t3-cli.sh`) reads the record, resolves it through symlinks, and execs it — unless
  the record names the entry itself, in which case it runs the bundled `bin.mjs` instead of
  re-entering. A PATH that resolves to npm's global `t3` and a `~/.local/bin/t3` shim therefore
  land on the same runtime.
- `t3-proxy --apply` compares the wrapper and `service.env` with what it is about to write and runs
  `service restart` only when one of them changed, so a same-version re-run still applies a new
  `--port`, `--host` or runtime.
