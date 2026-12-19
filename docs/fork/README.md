# @ahzknarf/t3code

A fork of [T3 Code](https://github.com/pingdotgg/t3code) taken from `v0.1.17` plus an opt-in peer reverse
proxy, a Hub-side profile sync for client settings, and a built-in SSH broker for agents (also
available as a standalone process). It ships the bundled server and web client, `t3-proxy` to hand
this host's background service to the fork (or give it back to the official build), and
`t3-ssh-broker`.

`t3` is the CLI. `t3-proxy` manages this host's background service: take it over, upgrade it, or
give it back to the official build. `t3-ssh-broker` is the optional standalone SSH MCP broker
described below.

## Install

```bash
npm install -g @ahzknarf/t3code@latest \
  --allow-scripts=koffi,node-pty,onnxruntime-node
```

`--allow-scripts` is required: npm 11 skips dependency lifecycle scripts by default, and
koffi, node-pty and onnxruntime-node unpack or build native binaries in theirs. Without it the
terminal, PTY and local speech features fail at runtime.

This package is a prerelease, so `npm install -g @ahzknarf/t3code` without a version needs the same
flag too. Use `@<version>` instead of `@latest` to pin a build and skip surprise upgrades.

## Take over the official service

Works whether or not an official T3 Code install is already here: the data directory keeps its
format, because this build carries no new database migrations.

```bash
t3-proxy                        # read-only plan
t3-proxy --apply --allow-downgrade
```

`--allow-downgrade` is needed the first time only: `0.1.17-proxy.N` sorts below `0.1.17` in semver,
and `t3 service install` refuses to replace a newer installed service without it.

What `--apply` writes, all under the T3 home (`~/.t3` or `$T3CODE_HOME`):

- `runtime/versions/<version>/t3` — a wrapper that runs the npm-installed `dist/bin.mjs`. Upstream
  downloads this file from a GitHub release of the same version; a fork version has no release.
- `~/.local/bin/t3` — a shim pointing at that wrapper. An existing file is kept as
  `t3.bak-<timestamp>` first. `t3-proxy` is npm's own bin link, relinked on every install, so the
  runtime shim never shadows it.
- `service.env` — `T3CODE_PEER_PROXY=1`, so the server answers `/proxy/env/<id>/` for linked
  environments. Existing `T3CODE_HOST` and `T3CODE_PORT` are left alone; pass `--host`/`--port` to change them.
- the user-level service unit, via the fork CLI's own `service install`.

Useful flags: `--base-dir`, `--bin-dir`, `--node <path>` (required when `node` resolves to a
version-manager shim such as `/run/user/…/fnm_multishells/…`, which does not survive a reboot),
`--no-service` (seed files only) and `--no-shim` (leave the `t3` shims alone).

The takeover stays in effect without per-command environment:

- `runtime/versions/<version>/t3` defaults `T3CODE_PEER_PROXY=1`, so every command that reaches it
  runs with the proxy on. An explicit `T3CODE_PEER_PROXY=0` still wins. With a non-default
  `--base-dir`, the wrapper defaults `T3CODE_HOME` to that directory the same way, and an explicit
  `T3CODE_HOME` still wins.
- npm's `t3` entry (`dist/t3-cli.sh`) reads
  `${XDG_CONFIG_HOME:-$HOME/.config}/t3-proxy/active-runtime` and delegates to the recorded
  runtime. Whichever `t3` PATH resolves first, the npm global one or `~/.local/bin/t3`, runs the
  takeover, so `t3 environment link`, `t3 serve` and the rest need no hand-written environment.
- Re-running `t3-proxy --apply` on a version that is already installed restarts the service when the
  wrapper or `service.env` changed, so a new `--port`, `--host` or runtime reaches the running
  service. With nothing changed it leaves the service alone.

## Upgrade

```bash
t3-proxy --upgrade                          # newest published build
t3-proxy --upgrade --version 0.1.17-proxy.1 # a specific one
```

It runs `npm install -g <package>@<version> --allow-scripts=<detected>`, then re-runs the takeover from
the newly installed build, so the recorded version, the runtime directory and the unit stay in
step. Without `--upgrade` you can do the two steps yourself:

```bash
npm install -g @ahzknarf/t3code@latest --allow-scripts=koffi,node-pty,onnxruntime-node
t3-proxy --apply
```

## Roll back to the official build

```bash
t3-proxy --apply --uninstall
t3-proxy --apply --uninstall --official 0.1.17   # pick the runtime to restore
```

It stops the fork service, removes `T3CODE_PEER_PROXY` from `service.env`, points the `t3` shim back at an
official runtime (the newest non-prerelease under `runtime/versions`, or a `t3.bak-*`), and runs
that build's `service install`.

It also deletes the `active-runtime` pointer, so npm's `t3` entry stops delegating. If npm's `t3`
still comes first on `PATH`, it says so and prints the fix — `npm uninstall -g <package>` — because
until then every `t3` keeps running the fork's bundled CLI over the restored official runtime.

With no official runtime left on the host, it says so instead of guessing:

```bash
curl -fsSL https://t3.codes/install.sh | sh
t3 service install
```

## SSH broker

The package also installs `t3-ssh-broker`: a standalone HTTP MCP server that opens SSH sessions for
agents with credentials they never see. It does password or key auth, chains through jump hosts, and
enforces one of three permission modes per host — `read-only` (an inspection allowlist),
`standard` (everything but a blocked list of destructive commands) or `full` — redacting secrets from
the output and logging every action. It is one bundled file, `dist/t3-ssh-broker.mjs`, on plain
Node, and does not need this package's server to be running.

```bash
t3-ssh-broker --help                                               # Usage: t3-ssh-broker [options]
t3-ssh-broker --state-dir /var/lib/t3-ssh-broker --print-tokens   # admin and MCP tokens
t3-ssh-broker --state-dir /var/lib/t3-ssh-broker                  # listen on 127.0.0.1:3790
```

By default the Hub runs the broker itself (`mode: builtin`), so there is nothing to install or
start: `Settings → Labs → SSH hosts` opens with the broker online, `Add host` works right away,
and the Hub registers a `t3-ssh` MCP server with the current token on every connected machine —
including machines that were linked before this existed. Agents never need the broker URL or the
token by hand, and there is no broker port to expose.

A separate process is still supported. Switch `Settings → Labs → SSH hosts → Connection and
advanced settings` to `External t3-ssh-broker`, point it at the loopback broker and paste its
admin token; auto-detect still finds a local one. Either mode serves the same
`https://<hub>/proxy/hub/ssh/mcp` endpoint.

The repository's `docs/fork/ssh-broker.md` has the systemd unit, a Proxmox VE walkthrough and an
agent skill template for `@ssh:<alias>`.

## Notes

- Run the server with `t3 serve`, not `t3-proxy serve`: `t3-proxy` is this tool now, and the proxy
  comes from `T3CODE_PEER_PROXY=1` in `service.env`, which `t3-proxy --apply` writes.
- Do not run `t3 update` or the in-app updater. Both resolve versions upstream: `t3 update` reads the
  release index of `pingdotgg/t3code`, and the in-app check reads the npm package `t3`. Either would
  install the official build over this fork.
- Repository patches for `@cursor/sdk`, `@ff-labs/fff-node` and `node-pty` cannot reach an npm install;
  the published package uses the registry code for them.
- `t3-proxy` is bash, so the systemd/launchd side is Unix only. Windows installs use a scheduled task
  and have to be handled separately.

Source, the diff against upstream and the merge runbook live in the repository under `docs/fork/`:
`fork-changes.md`, `intrusion-audit.md`, `upstream-merge.md` and `ssh-broker.md`.
