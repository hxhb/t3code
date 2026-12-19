# SSH broker

The broker lets an agent work on remote machines without ever seeing a password or a key. It
listens for MCP calls over HTTP, resolves the host alias the agent names, builds the OpenSSH
command line itself (including any jump chain), applies the host's permission policy, redacts
secrets out of the output, and appends an audit line. It ships with this package as
`t3-ssh-broker` and runs on bare Node; it shares no code with the T3 Code server, so it keeps
running when the Hub restarts.

The source lives in `scripts/ssh-broker/` and runs from a checkout with
`node scripts/ssh-broker/cli.ts`.

## Architecture

```
Agent ──POST https://<hub>/proxy/hub/ssh/mcp (Bearer <mcpToken>)──► Hub
      Hub ──POST http://127.0.0.1:3790/mcp ──► t3-ssh-broker ──► OpenSSH ──► jump hop(s) ──► target host
Settings UI ──/proxy/hub/ssh/*──► Hub ──/admin/* (Bearer <adminToken>)──► t3-ssh-broker
```

The broker itself never needs a reachable port. `POST /proxy/hub/ssh/mcp` on the Hub is the
broker's `/mcp` route carried over the Hub's own HTTPS origin: the Hub forwards the call, headers
and body unchanged, to the loopback broker, which authenticates the MCP token exactly as it would
locally. That is why a machine on PVE, WSL or a laptop reaches the same broker as
`https://<hub-host>/proxy/hub/ssh/mcp` while `t3-ssh-broker` keeps listening on
`127.0.0.1:3790`.

### Built-in mode

By default the Hub runs the broker itself (`mode: builtin`), so a fresh install needs no state
directory, service unit or admin token: `Settings → Labs → SSH hosts` shows it running, the
host count and the MCP endpoint, and `Add host` works immediately.
`GET /proxy/hub/ssh/mcp-provision` hands the open page the MCP token and its fingerprint, and
`HubSshMcpSync` registers that token as a `t3-ssh` HTTP MCP server on every connected machine.
`POST /proxy/hub/ssh/rotate-mcp-token`, behind a confirmation in the panel, replaces the token;
with automatic registration on, every connected machine receives it right away.

The standalone process remains the alternative: switch the panel to `External t3-ssh-broker`,
point it at the loopback broker and paste the admin token. Both modes answer the same
`/proxy/hub/ssh/mcp` endpoint, so an agent's configuration never changes.

OpenSSH runs as the broker's child process: one `SSH_ASKPASS` helper and one `ProxyCommand` script
per hop, so the password or passphrase reaches `ssh` without ever appearing on a command line.

Two tokens, generated on first start and kept in the state directory:

- The **MCP token** authenticates `/mcp`, which is the only route an agent needs. It cannot call
  `/admin/*`.
- The **admin token** authenticates `/admin/*` (health, hosts, audit). It cannot call `/mcp`.

In built-in mode the Hub creates and keeps both tokens itself; in external mode the standalone
broker does. Reset the MCP token from the panel either way.

The browser never holds the admin token: the Hub stores it in `hub-ssh-broker.json` under its own
base directory and forwards `/proxy/hub/ssh/*` to the broker's `/admin/*` with it attached. That is
also why the broker URL must be loopback or a private address.

The two Hub routes keep their tokens apart: `/proxy/hub/ssh/mcp` carries only what the caller
already sent (the MCP token), and `/proxy/hub/ssh/*` carries only admin calls, so the admin token
never takes part in an `/mcp` exchange and an agent never gains admin access.

## State

Everything lives under `--state-dir` (default `~/.t3-ssh-broker`), mode `0700`:

| File          | Contents                                                                              |
| ------------- | ------------------------------------------------------------------------------------- |
| `master.key`  | 32-byte AES-256-GCM key for `hosts.enc`, mode `0600`.                                 |
| `tokens.json` | The MCP and admin tokens, mode `0600`.                                                |
| `hosts.enc`   | Host records with passwords, keys and passphrases, encrypted at rest.                 |
| `audit.jsonl` | One JSON line per policy decision and SSH run, mode `0600`.                           |
| `known_hosts` | The broker's own OpenSSH known-hosts file, used by `accept-new` and `yes` hosts only. |

## Hosts

A host record is a host, a port, a username, an authentication method (password, or a private key
with an optional passphrase), an optional `jumpHostId` that chains through another record, and a
permission mode. The alias doubles as the id the agent uses: a host saved as `web-1` is
`@ssh:web-1` in a prompt, and its id must match `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`.

| Mode        | Commands                                                                                                                                                                                                              | Files                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `read-only` | An allowlist of inspection commands (`ls`, `cat`, `grep`, `journalctl`, `docker logs`, `kubectl get`, `git status` …) plus any `allowedCommands` prefixes. No substitution, redirection or privilege escalation.      | Reads only.                                                                       |
| `standard`  | Everything except a blocked list: fork bombs, piping a download into a shell, disk formatting, raw writes to block devices, host shutdown, flushing firewalls, changing account credentials, editing SSH/sudo access. | Reads and writes, minus protected paths such as `/etc/sudoers` and `/etc/shadow`. |
| `full`      | Everything, minus the host's own `blockedPatterns`.                                                                                                                                                                   | Reads and writes.                                                                 |

Each record can also carry `blockedPatterns` (regular expressions checked in every mode) and a
`defaultCwd` that `ssh_exec` uses when the agent passes none.

### Testing a host

`POST /admin/hosts/test` takes an unsaved host record, resolves its `jumpHostId` against the stored
records, opens one connection down that chain and answers
`{ ok, latencyMs, banner?, error? }`. Nothing is written: the draft never reaches `hosts.enc`, and
the attempt lands in `audit.jsonl` as `admin.host.test-draft`. The Hub exposes it as
`POST /proxy/hub/ssh/hosts/test`, which is what the settings panel calls.

- Creating a host runs that draft test first and saves only when it connected, so a typo in the
  address, port, key or host-key policy surfaces before the credentials are stored. A failed test
  keeps the dialog open with the broker's error, `error` carries its `[t3-ssh hint]` when it has
  one, and `Save anyway` stores the record for a machine that is merely offline.
- `Test connection` probes whatever is in the dialog at any time, in both create and edit mode;
  editing a saved host can test the new draft without replacing the stored secrets first.
- `Test all` on the hosts list probes four saved hosts at a time and shows each row's latest
  result, then one summary.

### Credentials

Password hosts store one password. Private-key hosts accept either the PEM key itself or
`privateKeyPath`, the path to a key file on the Hub's own machine. A pasted key takes priority;
the path is used when no key content is saved, and the broker hands that file to OpenSSH instead
of writing a temporary copy. An encrypted key takes the passphrase in `passphrase`; leaving the
field blank while editing keeps the saved one. Only `hasPassword`, `hasPrivateKey` and
`hasPassphrase` travel back to the browser, so the panel shows badges rather than secrets.

### Host keys

`strictHostKeyChecking` decides how the broker's OpenSSH call treats a host fingerprint:

| Value          | Behaviour                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| `no` (default) | Auto-trust: known-host files are ignored, so any fingerprint is accepted with no prompt — jump hops too. |
| `accept-new`   | Trust the first fingerprint of a host, write it to `known_hosts`, and refuse a later change.             |
| `yes`          | Strict: only fingerprints already in `known_hosts` connect.                                              |

Auto-trust suits a first-run install that reaches machines nobody has connected to before, and
that is what the panel picks for a new host. To tighten a host, connect once with
`accept-new` so its fingerprint lands in the broker's own `known_hosts` (under the state
directory, never the login user's `~/.ssh/known_hosts`), then switch it to `yes`.

Agents get four tools: `ssh_list_hosts` (id, label, permission mode, description; never addresses
or usernames), `ssh_exec`, `ssh_read_file` and `ssh_write_file`. Output is redacted for PEM keys,
the stored secrets and well-known credential tokens, and truncated at the byte budget the call
asks for.

## Deploy on a Proxmox VE host

Run the broker on a machine that can reach the targets — usually the PVE host itself, on the
management network — as its own unprivileged user, so the credentials it holds belong to nothing
else.

```bash
useradd --system --home-dir /var/lib/t3-ssh-broker --create-home \
  --shell /usr/sbin/nologin t3-ssh-broker
chmod 0700 /var/lib/t3-ssh-broker
npm install -g @ahzknarf/t3code@latest --allow-scripts=koffi,node-pty,onnxruntime-node
```

The package's `t3-ssh-broker` bin is the bundled `dist/t3-ssh-broker.mjs`; `command -v
t3-ssh-broker` should answer `/usr/local/bin/t3-ssh-broker`. The OpenSSH client must be installed
(`openssh-client` on Debian/Proxmox); set `T3_SSH_BIN` if `ssh` is somewhere unusual.

`/etc/systemd/system/t3-ssh-broker.service`:

```ini
[Unit]
Description=T3 Code SSH broker (HTTP MCP)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=t3-ssh-broker
Group=t3-ssh-broker
ExecStart=/usr/local/bin/t3-ssh-broker --state-dir /var/lib/t3-ssh-broker
Environment=HOME=/var/lib/t3-ssh-broker
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
ReadWritePaths=/var/lib/t3-ssh-broker

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now t3-ssh-broker
journalctl -u t3-ssh-broker -f        # "t3 ssh broker listening on http://127.0.0.1:3790"
```

`--host` defaults to `127.0.0.1` and `--port` to `3790`; `T3_SSH_BROKER_HOST`,
`T3_SSH_BROKER_PORT` and `T3_SSH_BROKER_STATE_DIR` set the same values. Those defaults are also
the Hub's default broker address, `http://127.0.0.1:3790`, so a local broker needs no URL edit.
Leave `--host` on loopback: agents reach the broker through
`https://<hub-host>/proxy/hub/ssh/mcp`, so nothing has to be exposed — no Tailscale route to port
3790, no port forward, no TLS on the broker. Widen `--host` to a private address only when the Hub
itself runs on another machine, and never past that — the broker speaks plain HTTP and the Hub
accepts only loopback or private-network broker URLs anyway.

Print the tokens once the service is up:

```bash
sudo -u t3-ssh-broker t3-ssh-broker --state-dir /var/lib/t3-ssh-broker --print-tokens
```

## Wire it up

1. **Settings → Labs → SSH hosts → Auto-detect local broker** (Hub only): the Hub reads the broker's
   token file on the same machine — `$T3_SSH_BROKER_STATE_DIR/tokens.json`,
   `<base-dir>/ssh-broker/tokens.json`, `~/.t3-ssh-broker/tokens.json`, then
   `/var/lib/t3-ssh-broker/tokens.json` — tries each admin token it finds against the default
   `http://127.0.0.1:3790`, and saves the working one with the broker enabled. Only a loopback URL
   qualifies, because the token files are local; `T3_SSH_BROKER_DISABLE_DEFAULT_TOKEN_SCAN=1` skips
   the home and `/var/lib` files.
2. **Or fill the form by hand**: broker URL `http://127.0.0.1:3790` and the admin token from
   `--print-tokens`; the MCP endpoint defaults to the page's own Hub address plus
   `/proxy/hub/ssh/mcp` — `https://t3.apps.imzlp.com/proxy/hub/ssh/mcp` on that Hub — and a
   `Use Hub URL` button puts it back after an edit. Saving runs a health check, which reports the
   broker version and host count when the URL, token and service are right.
3. **Settings → Labs → SSH hosts → Add host**: alias, host, port, username, authentication (a
   password, or a private key plus an optional passphrase and an optional key path on the Hub's
   machine), jump host, permission mode, and under advanced options the host-key policy and the
   default working directory. A new host cannot be saved without a password or with neither a key
   nor a key path; editing keeps the saved secret when the field stays blank. The alias is what a
   prompt types as `@ssh:<alias>`, and the composer's host button inserts it for you.
4. **Settings → Tools → MCP servers → Add an MCP server** on any machine — PVE, WSL, Mac, a laptop:
   HTTP transport, URL `https://<hub-host>/proxy/hub/ssh/mcp`, and one header
   `Authorization: Bearer <mcpToken>` (mark it secret). That is the whole setup: the address is the
   same everywhere the Hub serves, and no machine needs a route to port 3790. The Hub profile
   carries MCP server entries to other machines, but secrets are stripped on the way, so each
   machine pastes the token once.

Check the endpoint without an agent:

```bash
curl -s http://127.0.0.1:3790/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

From any other machine, call the Hub's route with the same header:

```bash
curl -s https://<hub-host>/proxy/hub/ssh/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Agent skill template

Drop this in the agent's skills directory (for Codex and Vibe: `~/.codex/skills/ssh-hosts/SKILL.md`)
on each machine whose agents should use the broker. It is the part that turns a host alias into a
tool call, and it keeps the agent from hunting for credentials the broker already holds.

```markdown
---
name: ssh-hosts
description: Works on the remote SSH hosts configured in T3 Code's SSH broker. Use when a prompt names a host as @ssh:<alias>, or asks for work on one of those machines by alias.
---

# SSH hosts

A prompt that names a host as `@ssh:<alias>` (or by a configured alias alone) is a request to work
on that machine through the SSH broker's MCP tools. Never open your own SSH session.

1. Call `ssh_list_hosts` first, and match the alias to an entry's `id`. Never guess a hostname, a
   user or a port; the broker keeps them, and `ssh_list_hosts` is the only source you have.
2. Pick the narrowest tool: `ssh_read_file` to look at a file, `ssh_exec` to run a command (pass
   `cwd` when the work belongs in a directory), `ssh_write_file` for a whole-file write (pass
   `mode` for anything executable).
3. Read the result's `exit code` and `isError`. `Blocked by policy: …` is the broker refusing that
   command in the host's permission mode — report it, and do not retry the same command spelled
   another way. A file read that failed carries the remote's own message (missing file, permission
   denied), so act on that rather than re-reading.
4. Long output is truncated at the broker. Narrow the command (`tail`, `grep`, `sed -n`) instead of
   re-running it with a bigger budget.
5. Never look for, copy or prompt for SSH keys, passwords or passphrases, and never test which of
   them work: the broker holds them, feeds them to OpenSSH itself, and redacts them from output.
```

## Operations

### `Permission denied`

The broker appends a `[t3-ssh hint]` line to a rejected login. For a password host it names
`username@host:port` and suggests checking the password, the username and the remote `sshd`
policy (`PasswordAuthentication no`, `PermitRootLogin prohibit-password`); for a key host it
points at `~/.ssh/authorized_keys` on the target and at a missing passphrase. A key that works by
hand but fails here is usually one the broker reads from `privateKeyPath`: confirm the file's
permissions on the Hub's machine and that the passphrase saved with the host matches. Since
`no` ignores host keys, a fingerprint is never the reason for `Permission denied`; a strict
`yes` host reports `Host key verification failed` instead.

- Recent audit lines are in the same `Settings → Labs → SSH hosts` panel; the raw feed is
  `GET /admin/audit?limit=N` (or `/proxy/hub/ssh/audit` through the Hub).
- Rotate both tokens by deleting `tokens.json` in the state directory and restarting the service,
  then updating `Settings → Labs → SSH hosts` and every machine's MCP server header.
- The broker logs one line on start and nothing else; `journalctl -u t3-ssh-broker` has the
  crash output.
- `--print-tokens` reads or creates `tokens.json` and exits, so it is safe against a running
  service.
- `--help` prints `Usage: t3-ssh-broker [options]` with the full flag list.
