#!/usr/bin/env bash
# Hands this host's T3 Code boot service to this fork, restores the official one, or upgrades it.
#
#   t3-proxy                       # read-only plan: what would change
#   t3-proxy plan                  # same as above
#   t3-proxy install               # seed the fork runtime and install the service
#   t3-proxy upgrade [version]     # install the newest build from npm, then install
#   t3-proxy uninstall             # stop the fork, restore the official service (--dry-run previews)
#   t3-proxy status                # read-only diagnostics: package, node, runtime, PATH, service
#
# Seeding writes <base>/runtime/versions/<version>/t3 as a wrapper around the npm-installed CLI:
# `t3 service install` downloads that version's archive from a GitHub release, and a fork
# version has no release, so install skips the download and writes the unit upstream would have.
set -euo pipefail

# Resolves symlinks and trailing slashes without GNU readlink -f, which macOS lacks.
resolve_path() {
  local target="${1:-}" hops=0 link dir real_dir
  [ -n "$target" ] || return 0
  case "$target" in
    /*) ;;
    *) target="$(pwd)/$target" ;;
  esac
  while [ -L "$target" ] && [ "$hops" -lt 40 ]; do
    link="$(readlink "$target" 2>/dev/null || true)"
    [ -n "$link" ] || break
    case "$link" in
      /*) target="$link" ;;
      *) target="$(dirname "$target")/$link" ;;
    esac
    hops=$((hops + 1))
  done
  if [ -d "$target" ]; then
    (CDPATH= cd -P "$target" 2>/dev/null && pwd -P) || printf '%s\n' "$target"
    return 0
  fi
  dir="$(dirname "$target")"
  if [ -d "$dir" ]; then
    real_dir="$(CDPATH= cd -P "$dir" 2>/dev/null && pwd -P)" || real_dir="$dir"
    printf '%s/%s\n' "${real_dir%/}" "$(basename "$target")"
    return 0
  fi
  printf '%s\n' "$target"
}

# Directory form of resolve_path; keeps a missing directory as typed.
canonical_dir() {
  local resolved
  if resolved="$(CDPATH= cd -P "$1" 2>/dev/null && pwd -P)"; then
    printf '%s' "$resolved"
  else
    printf '%s' "$1" | sed 's:/*$::'
  fi
}

SELF="$(resolve_path "${BASH_SOURCE[0]}")"
SELF_DIR="$(dirname "$SELF")"

die() { printf '[t3-proxy] %s\n' "$*" >&2; exit 1; }
say() { printf '[t3-proxy] %s\n' "$*"; }

# Writes a value as one single-quoted word, so a path with spaces, $ or ' survives sh.
sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

help_requested() {
  local arg
  for arg in "$@"; do
    case "$arg" in
      -h|--help) return 0 ;;
    esac
  done
  return 1
}

upgrade_requested() {
  local arg first=1
  for arg in "$@"; do
    [ "$arg" = "--upgrade" ] && return 0
    if [ "$first" -eq 1 ] && [ "$arg" = "upgrade" ]; then
      return 0
    fi
    first=0
  done
  return 1
}

# npm replaces this file while it runs, and bash reads a script incrementally. Continue from a copy
# so the lines after the install cannot be swapped out mid-read.
if [ -z "${T3CODE_SERVICE_UPGRADING:-}" ] && upgrade_requested "$@" && ! help_requested "$@"; then
  isolation_dir="$(mktemp -d "${TMPDIR:-/tmp}/t3-proxy.XXXXXX")"
  cp "$SELF" "$isolation_dir/t3-proxy.sh"
  exec env T3CODE_SERVICE_UPGRADING=1 T3CODE_SERVICE_UPGRADE_TMP="$isolation_dir" \
    bash "$isolation_dir/t3-proxy.sh" "$@" --apply
fi

# The upgraded copy removes its isolation directory on every exit, including a failed install.
if [ -n "${T3CODE_SERVICE_UPGRADE_TMP:-}" ]; then
  trap 'rm -rf "$T3CODE_SERVICE_UPGRADE_TMP"' EXIT
fi

package_name_from_layout() {
  local manifest="$SELF_DIR/../package.json"
  [ -f "$manifest" ] || return 1
  grep -q '"t3-proxy"' "$manifest" || return 1
  sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest" | head -1
}

BASE="${T3CODE_HOME:-$HOME/.t3}"
STATE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/t3-proxy"
STATE_FILE="$STATE_DIR/active-runtime"
PKG="${T3CODE_SERVICE_PACKAGE:-$(package_name_from_layout || true)}"
[ -n "$PKG" ] || PKG="@ahzknarf/t3code"
BIN_DIR="$HOME/.local/bin"
CLI=""
HOST=""
PORT=""
OFFICIAL=""
TARGET="latest"
APPLY=0
INSTALL_SERVICE=1
WRITE_SHIM=1
ALLOW_DOWNGRADE=0
UNINSTALL=0
UPGRADE=0
STATUS=0

usage() {
  cat <<'EOF'
Usage: t3-proxy [command] [options]

Commands:
  plan (default)      Read-only preview of what would change.
  install             Seed the fork runtime and install the boot service (same as --apply).
  upgrade [version]   Install <package>@<version> from npm, then install (same as --upgrade).
  uninstall           Stop the fork and restore the official service (same as --apply --uninstall).
  status              Read-only diagnostics: package, node, runtime, service.env, PATH, service.

Options:
  --base-dir <path>      T3 home to serve. Default: $T3CODE_HOME or ~/.t3.
  --package <name>       Fork package name. Default: read from this package, else @ahzknarf/t3code.
  --cli <path>           dist/bin.mjs to pin. Default: this package's, else the npm install.
  --node <path>          Node binary the service runs. Default: node on PATH.
  --bin-dir <path>       Where the t3 shim goes. Default: ~/.local/bin.
  --host <addr>          Write T3CODE_HOST. Default: keep the existing service.env value.
  --port <n>             Write T3CODE_PORT. Default: keep the existing service.env value.
  --apply                Write files and install. Without it nothing changes.
  --upgrade              Run npm install -g <package>@<version> first, then --apply. Implies --apply.
  --version <tag|ver>    With --upgrade: what to install. Default: latest.
  --uninstall            With --apply: stop the fork service and restore the official one.
  --dry-run              With uninstall: preview the restore without changing anything.
  --official <version>   With --uninstall: which official runtime to restore. Default: newest.
  --no-service           Leave the service unit alone; only touch runtime, shims and service.env.
  --no-shim              Leave the existing t3 shims alone.
  --allow-downgrade      Pass --allow-downgrade to service install.
  -h, --help             Print this text.
EOF
}

# Subcommand aliases keep every original flag spelling working.
case "${1:-}" in
  plan) shift ;;
  install) APPLY=1; shift ;;
  upgrade)
    APPLY=1
    UPGRADE=1
    shift
    case "${1:-}" in
      ""|-*) ;;
      *) TARGET="$1"; shift ;;
    esac
    ;;
  uninstall) APPLY=1; UNINSTALL=1; shift ;;
  status) STATUS=1; shift ;;
esac

while [ $# -gt 0 ]; do
  case "$1" in
    --base-dir) BASE="${2:?}"; shift 2 ;;
    --package) PKG="${2:?}"; shift 2 ;;
    --cli) CLI="${2:?}"; shift 2 ;;
    --node) NODE="${2:?}"; shift 2 ;;
    --bin-dir) BIN_DIR="${2:?}"; shift 2 ;;
    --host) HOST="${2:?}"; shift 2 ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --official) OFFICIAL="${2:?}"; shift 2 ;;
    --version) TARGET="${2:?}"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --upgrade) UPGRADE=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --dry-run) APPLY=0; shift ;;
    --no-service) INSTALL_SERVICE=0; shift ;;
    --no-shim) WRITE_SHIM=0; shift ;;
    --allow-downgrade) ALLOW_DOWNGRADE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

NODE="${NODE:-$(command -v node || true)}"
[ -n "$NODE" ] || die "node is not on PATH."
NODE="$(resolve_path "$NODE")"
case "$NODE" in
  *fnm_multishells*|*/proc/*)
    real_node="$("$NODE" -e 'process.stdout.write(require("node:fs").realpathSync(process.execPath))' 2>/dev/null || true)"
    if [ -n "$real_node" ]; then
      NODE="$real_node"
    fi
    case "$NODE" in
      *fnm_multishells*|*/proc/*)
        if [ "$APPLY" -eq 1 ]; then
          die "node resolves to $NODE, which does not survive a reboot. Install Node system-wide, or pass --node <path>."
        fi
        say "warning      node resolves to $NODE, which does not survive a reboot"
        ;;
    esac
    ;;
esac

node_version_is_supported() {
  "$NODE" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 16) ? 0 : 1);'
}

if ! node_version_is_supported 2>/dev/null; then
  die "node $("$NODE" --version 2>/dev/null || true) at $NODE is too old; t3 needs Node >= 22.16. Install a newer Node, or pass --node <path>."
fi

# npm 11 runs dependency lifecycle scripts only for the packages an install names.
scripted_dependencies() {
  "$NODE" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const packageRoot = process.argv[1];
    const hooks = ["preinstall", "install", "postinstall"];
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    } catch {
      process.exit(0);
    }
    const found = [];
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      try {
        const dependency = JSON.parse(
          fs.readFileSync(path.join(packageRoot, "node_modules", name, "package.json"), "utf8"),
        );
        const scripts = dependency.scripts ?? {};
        if (hooks.some((hook) => scripts[hook] !== undefined)) found.push(name);
      } catch {
        // An uninstalled dependency cannot be inspected; the install creates it.
      }
    }
    process.stdout.write(found.join(","));
  ' "$1"
}

if [ "$UPGRADE" -eq 1 ]; then
  [ "$UNINSTALL" -eq 0 ] || die "--upgrade and --uninstall cannot be combined."
  command -v npm >/dev/null 2>&1 || die "npm is not on PATH."
  npm_root="$(npm root -g 2>/dev/null || true)"
  [ -n "$npm_root" ] || die "npm root -g returned nothing."

  allow_scripts=""
  if [ -d "$npm_root/$PKG" ]; then
    allow_scripts="$(scripted_dependencies "$npm_root/$PKG" || true)"
  fi
  # A fresh install cannot be inspected, so fall back to the packages this build always carries.
  [ -n "$allow_scripts" ] || allow_scripts="koffi,node-pty,onnxruntime-node"

  # npm before 11 rejects --allow-scripts, and npm 11+ only runs lifecycle scripts it is told about.
  npm_major="$(npm --version 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
  case "$npm_major" in
    ""|*[!0-9]*) npm_major=0 ;;
  esac
  # onnxruntime-node's postinstall aborts on an HTTP 302 redirect, so skip its binary download.
  if [ "$npm_major" -ge 11 ]; then
    say "upgrading    npm install -g $PKG@$TARGET --allow-scripts=$allow_scripts"
    ONNXRUNTIME_NODE_INSTALL="${ONNXRUNTIME_NODE_INSTALL:-skip}" \
      npm install -g "$PKG@$TARGET" "--allow-scripts=$allow_scripts"
  else
    say "upgrading    npm install -g $PKG@$TARGET (npm $npm_major omits --allow-scripts)"
    ONNXRUNTIME_NODE_INSTALL="${ONNXRUNTIME_NODE_INSTALL:-skip}" npm install -g "$PKG@$TARGET"
  fi

  new_cli="$npm_root/$PKG/dist/bin.mjs"
  [ -f "$new_cli" ] || die "npm install left no $new_cli."
  # The tool shipped as dist/fork-service.sh before the rename, so accept either name: an
  # upgrade can start in an older build and finish in the one it just installed, or the reverse.
  new_self=""
  for candidate in "$npm_root/$PKG/dist/t3-proxy.sh" "$npm_root/$PKG/dist/fork-service.sh"; do
    if [ -f "$candidate" ]; then
      new_self="$candidate"
      break
    fi
  done
  [ -n "$new_self" ] || die "npm install left no t3-proxy script under $npm_root/$PKG/dist."

  forward=(--apply --cli "$new_cli" --package "$PKG" --base-dir "$BASE" --bin-dir "$BIN_DIR" --node "$NODE")
  [ -z "$HOST" ] || forward+=(--host "$HOST")
  [ -z "$PORT" ] || forward+=(--port "$PORT")
  [ "$WRITE_SHIM" -eq 1 ] || forward+=(--no-shim)
  [ "$INSTALL_SERVICE" -eq 1 ] || forward+=(--no-service)
  [ "$ALLOW_DOWNGRADE" -eq 0 ] || forward+=(--allow-downgrade)
  # exec does not run this process's EXIT trap, so clear the copy before handing off.
  if [ -n "${T3CODE_SERVICE_UPGRADE_TMP:-}" ]; then
    rm -rf "$T3CODE_SERVICE_UPGRADE_TMP"
  fi
  say "handing off  $new_self"
  exec env -u T3CODE_SERVICE_UPGRADING -u T3CODE_SERVICE_UPGRADE_TMP "$new_self" "${forward[@]}"
fi

# Prefer the CLI shipped next to this script, so a stale shim on PATH cannot pin an old runtime.
if [ -z "$CLI" ] && [ -f "$SELF_DIR/bin.mjs" ]; then
  CLI="$SELF_DIR/bin.mjs"
fi
if [ -z "$CLI" ]; then
  cli_shim="$(command -v t3-proxy || true)"
  if [ -n "$cli_shim" ]; then
    # The shim resolves to dist/t3-proxy.sh, so the CLI sits next to it, never at the shim.
    shim_cli="$(dirname "$(resolve_path "$cli_shim")")/bin.mjs"
    if [ -f "$shim_cli" ]; then
      CLI="$shim_cli"
    fi
  fi
fi
if [ -z "$CLI" ]; then
  npm_root="$(npm root -g 2>/dev/null || true)"
  CLI="$npm_root/$PKG/dist/bin.mjs"
fi
[ -f "$CLI" ] || die "$CLI is missing. Run: npm install -g $PKG --allow-scripts=koffi,node-pty,onnxruntime-node"
CLI="$(resolve_path "$CLI")"

version_out="$(NO_COLOR=1 "$NODE" "$CLI" --version 2>&1 || true)"
VERSION="$(printf '%s\n' "$version_out" | tr -d '\r' | awk 'NR == 1 { print $2 }' | sed 's/^v//')"
[ -n "$VERSION" ] || die "Could not read the version from $CLI. Output: $version_out"
VER_DIR="$BASE/runtime/versions/$VERSION"
ENV_FILE="$BASE/service.env"

# Reads one key, tolerating leading whitespace and an export prefix.
read_env() {
  local key="$1" file="${2:-$ENV_FILE}"
  [ -f "$file" ] || return 0
  awk -v k="$key" '
    {
      line = $0
      sub(/^[[:space:]]+/, "", line)
      if (line ~ /^export[[:space:]]+/) sub(/^export[[:space:]]+/, "", line)
      if (index(line, k "=") == 1) {
        value = substr(line, length(k) + 2)
        sub(/^[[:space:]]+/, "", value)
      }
    }
    END { if (value != "") print value }
  ' "$file"
}

set_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  if ! awk -v k="$key" -v v="$value" '
    {
      line = $0
      stripped = line
      sub(/^[[:space:]]+/, "", stripped)
      if (stripped ~ /^export[[:space:]]+/) sub(/^export[[:space:]]+/, "", stripped)
      if (index(stripped, k "=") == 1) {
        if (!written) {
          print k "=" v
          written = 1
        }
        next
      }
      print line
    }
    END { if (!written) print k "=" v }
  ' "$ENV_FILE" >"$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  cat "$tmp" >"$ENV_FILE"
  rm -f "$tmp"
}

unset_env() {
  local key="$1" tmp
  [ -f "$ENV_FILE" ] || return 0
  tmp="$(mktemp)"
  if ! awk -v k="$key" '
    {
      line = $0
      stripped = line
      sub(/^[[:space:]]+/, "", stripped)
      if (stripped ~ /^export[[:space:]]+/) sub(/^export[[:space:]]+/, "", stripped)
      if (index(stripped, k "=") == 1) next
      print line
    }
  ' "$ENV_FILE" >"$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  cat "$tmp" >"$ENV_FILE"
  rm -f "$tmp"
}

# True for a shim this tool wrote: it carries the marker or points at a prerelease runtime.
is_proxy_generated() {
  local file="$1"
  [ -f "$file" ] || return 1
  grep -qF "# Generated by t3-proxy" "$file" 2>/dev/null && return 0
  grep -Eq 'runtime/versions/[^/]*-[^/]*/' "$file" 2>/dev/null
}

report_path_status() {
  local resolved resolved_real shim_real cli_real runtime_real
  resolved="$(command -v t3 || true)"
  if [ -z "$resolved" ]; then
    say "warning      t3 is not on PATH; add $BIN_DIR to PATH, for example:"
    say "             export PATH=\"$BIN_DIR:\$PATH\""
    return 0
  fi
  resolved_real="$(resolve_path "$resolved")"
  shim_real="$(resolve_path "$BIN_DIR/t3")"
  cli_real="$(resolve_path "$SELF_DIR/t3-cli.sh")"
  runtime_real="$(resolve_path "$VER_DIR/t3")"
  if [ "$resolved_real" != "$shim_real" ] && [ "$resolved_real" != "$cli_real" ] && [ "$resolved_real" != "$runtime_real" ]; then
    say "warning      t3 on PATH is $resolved_real, not $BIN_DIR/t3 or this package's dist/t3-cli.sh"
    say "             another t3 shadows the takeover; put $BIN_DIR first on PATH or remove that binary"
  fi
}

if [ "$STATUS" -eq 1 ]; then
  say "package      $PKG"
  say "version      $VERSION"
  say "cli          $CLI"
  say "t3 home      $BASE"
  say "node         $NODE ($("$NODE" --version 2>/dev/null || true), >= 22.16 required)"

  active_runtime=""
  if [ -f "$STATE_FILE" ]; then
    active_runtime="$(head -1 "$STATE_FILE")"
  fi
  if [ -z "$active_runtime" ]; then
    say "active-runtime (not set; $STATE_FILE is absent)"
  elif [ -x "$active_runtime" ]; then
    say "active-runtime $active_runtime (executable)"
  else
    say "active-runtime $active_runtime (missing or not executable)"
  fi

  for key in T3CODE_PEER_PROXY T3CODE_HOST T3CODE_PORT; do
    value="$(read_env "$key")"
    say "service.env  $key=${value:-(unset)}"
  done

  resolved_t3="$(command -v t3 || true)"
  if [ -n "$resolved_t3" ]; then
    real_t3="$(resolve_path "$resolved_t3")"
    say "t3 on PATH   $resolved_t3 -> $real_t3"
    if [ ! -f "$BIN_DIR/t3" ]; then
      say "             warning: $BIN_DIR/t3 is missing; run t3-proxy install"
    elif [ "$real_t3" != "$(resolve_path "$BIN_DIR/t3")" ]; then
      say "             warning: shadowed by $real_t3 (expected $BIN_DIR/t3)"
    fi
  else
    say "t3 on PATH   (not found)"
    say "             add $BIN_DIR to PATH, for example: export PATH=\"$BIN_DIR:\$PATH\""
  fi

  say "service status:"
  status_exit=0
  if [ -n "$active_runtime" ] && [ -x "$active_runtime" ]; then
    "$active_runtime" service status --base-dir "$BASE" || status_exit=$?
  else
    "$NODE" "$CLI" service status --base-dir "$BASE" || status_exit=$?
  fi
  if [ "$status_exit" -ne 0 ]; then
    say "service status exited with code $status_exit"
  fi
  exit 0
fi

# Stable official runtimes: "<version> <dir>", oldest first.
official_runtimes() {
  local dir version
  for dir in "$BASE"/runtime/versions/*/; do
    dir="${dir%/}"
    [ -x "$dir/t3" ] || continue
    version="$(NO_COLOR=1 "$dir/t3" --version 2>/dev/null | tr -d '\r' | awk '{print $2}' | sed 's/^v//' || true)"
    case "$version" in
      ""|"$VERSION"|*-*) continue ;;
    esac
    printf '%s %s\n' "$version" "$dir"
  done | sort -V
}

select_official() {
  if [ -n "$OFFICIAL" ]; then
    official_runtimes | awk -v want="$OFFICIAL" '$1 == want { print; exit }'
  else
    official_runtimes | tail -1
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  SELECTED="$(select_official)"
  OFFICIAL_DIR=""
  if [ -n "$SELECTED" ]; then
    OFFICIAL_DIR="${SELECTED#* }"
  fi
  say "cli          $CLI"
  say "version      $VERSION"
  say "t3 home      $BASE"
  if [ -n "$OFFICIAL_DIR" ]; then
    say "restore to   ${SELECTED% *} ($OFFICIAL_DIR)"
  else
    say "restore to   (no official runtime found under $BASE/runtime/versions)"
  fi
  if [ "$APPLY" -eq 0 ]; then
    say "plan only. Re-run with --apply to stop the fork service and restore the official one"
    exit 0
  fi

  if [ "$INSTALL_SERVICE" -eq 1 ]; then
    say "stopping     $CLI service uninstall --base-dir $BASE"
    "$NODE" "$CLI" service uninstall --base-dir "$BASE"
  else
    say "skipped      service uninstall (--no-service)"
  fi

  if [ -f "$ENV_FILE" ]; then
    unset_env T3CODE_PEER_PROXY
    say "dropped      T3CODE_PEER_PROXY from $ENV_FILE"
  fi

  # npm's t3 entry and the shims read this record; forget it with the runtime it pointed at.
  if [ -f "$STATE_FILE" ]; then
    rm -f "$STATE_FILE"
    say "cleared      $STATE_FILE"
  fi
  rmdir "$STATE_DIR" 2>/dev/null || true

  if [ "$WRITE_SHIM" -eq 1 ]; then
    mkdir -p "$BIN_DIR"
    for name in t3 t3-proxy; do
      target="$BIN_DIR/$name"
      if [ -f "$target" ] && grep -q 'runtime/versions' "$target" 2>/dev/null; then
        rm -f "$target"
        say "removed      $target"
      fi
    done
    # Only a real pre-takeover backup is worth restoring; fork shims are not official t3.
    backup=""
    for candidate in "$BIN_DIR"/t3.bak-*; do
      [ -e "$candidate" ] || continue
      is_proxy_generated "$candidate" && continue
      backup="$candidate"
    done
    if [ -n "$backup" ]; then
      cp -a "$backup" "$BIN_DIR/t3"
      chmod +x "$BIN_DIR/t3"
      say "restored     $BIN_DIR/t3 from $(basename "$backup")"
    elif [ -n "$OFFICIAL_DIR" ]; then
      {
        printf '#!/bin/sh\n'
        printf 'exec %s "$@"\n' "$(sh_quote "$OFFICIAL_DIR/t3")"
      } >"$BIN_DIR/t3"
      chmod +x "$BIN_DIR/t3"
      say "restored     $BIN_DIR/t3 -> $OFFICIAL_DIR/t3"
    fi
  fi

  if [ "$WRITE_SHIM" -eq 1 ]; then
    resolved_t3="$(command -v t3 || true)"
    if [ -n "$resolved_t3" ]; then
      resolved_real="$(resolve_path "$resolved_t3")"
      restored_real="$(resolve_path "$BIN_DIR/t3")"
      if [ "$resolved_real" != "$restored_real" ]; then
        case "$resolved_real" in
          */dist/t3-cli.sh | */dist/bin.mjs)
            say "warning      t3 on PATH is $resolved_real, ahead of $BIN_DIR/t3"
            say "             run: npm uninstall -g $PKG (the npm t3 entry hides the restored official t3)"
            ;;
        esac
      fi
    fi
  fi

  if [ "$INSTALL_SERVICE" -eq 0 ]; then
    say "skipped      service install (--no-service)"
    exit 0
  fi
  if [ -z "$OFFICIAL_DIR" ]; then
    say "No official runtime is installed here."
    say "Reinstall it with: curl -fsSL https://t3.codes/install.sh | sh && t3 service install"
    exit 0
  fi
  say "running      $OFFICIAL_DIR/t3 service install --base-dir $BASE --allow-downgrade"
  "$OFFICIAL_DIR/t3" service install --base-dir "$BASE" --allow-downgrade
  "$OFFICIAL_DIR/t3" service status --base-dir "$BASE"
  exit 0
fi

say "package      $PKG"
say "cli          $CLI"
say "version      $VERSION"
say "t3 home      $BASE"
say "runtime      $VER_DIR/t3"
say "service.env  $ENV_FILE"

if [ -f "$ENV_FILE" ]; then
  current_host="$(read_env T3CODE_HOST)"
  current_port="$(read_env T3CODE_PORT)"
  say "listens on   ${current_host:-127.0.0.1}:${current_port:-default}"
else
  say "service.env  (absent; the server defaults to loopback)"
fi

if [ "$APPLY" -eq 0 ]; then
  resolved_t3="$(command -v t3 || true)"
  say "takeover     $STATE_FILE"
  say "t3 on PATH   ${resolved_t3:-(not found)}"
  say "plan only. Re-run with --apply to write the runtime, shims and service.env"
  say "and to run: $VER_DIR/t3 service install --base-dir $BASE"
  say "or with --upgrade to install the newest build from npm first"
  exit 0
fi

mkdir -p "$VER_DIR"
old_runtime=""
if [ -f "$VER_DIR/t3" ]; then
  old_runtime="$(cat "$VER_DIR/t3")"
fi
{
  printf '#!/bin/sh\n'
  printf '# Generated by t3-proxy: runs the npm-installed fork CLI with proxy defaults.\n'
  printf 'export T3CODE_PEER_PROXY="${T3CODE_PEER_PROXY:-1}"\n'
  # A non-default t3 home has to reach every t3 invocation, not just the service unit.
  if [ "$(canonical_dir "$BASE")" != "$(canonical_dir "$HOME/.t3")" ]; then
    printf 'if [ -z "${T3CODE_HOME:-}" ]; then\n'
    printf '  T3CODE_HOME=%s\n' "$(sh_quote "$BASE")"
    printf '  export T3CODE_HOME\n'
    printf 'fi\n'
  fi
  printf 'exec %s %s "$@"\n' "$(sh_quote "$NODE")" "$(sh_quote "$CLI")"
} >"$VER_DIR/t3"
chmod +x "$VER_DIR/t3"
runtime_changed=0
[ "$old_runtime" = "$(cat "$VER_DIR/t3")" ] || runtime_changed=1

mkdir -p "$STATE_DIR"
printf '%s\n' "$VER_DIR/t3" >"$STATE_FILE"
say "takeover     $STATE_FILE"
printf '%s\n' "$VERSION" >"$VER_DIR/.install-complete"
say "seeded       $VER_DIR"

if [ "$WRITE_SHIM" -eq 1 ]; then
  mkdir -p "$BIN_DIR"
  # t3 only: the package's own bin owns t3-proxy, and npm relinks it on every install.
  for name in t3; do
    target="$BIN_DIR/$name"
    # Only a foreign t3 is worth saving; the fork shim from an earlier upgrade is not.
    if [ -e "$target" ] && ! is_proxy_generated "$target"; then
      backup="$target.bak-$(date +%Y%m%d%H%M%S)"
      cp -a "$target" "$backup"
      say "backed up    $backup"
    fi
    {
      printf '#!/bin/sh\n'
      printf '# Generated by t3-proxy\n'
      printf 'exec %s "$@"\n' "$(sh_quote "$VER_DIR/t3")"
    } >"$target"
    chmod +x "$target"
    say "shim         $target"
  done
fi

old_env=""
if [ -f "$ENV_FILE" ]; then
  old_env="$(cat "$ENV_FILE")"
fi
touch "$ENV_FILE"
set_env T3CODE_PEER_PROXY 1
if [ -n "$HOST" ]; then set_env T3CODE_HOST "$HOST"; fi
if [ -n "$PORT" ]; then set_env T3CODE_PORT "$PORT"; fi
env_changed=0
[ "$old_env" = "$(cat "$ENV_FILE")" ] || env_changed=1
if [ "$env_changed" -eq 1 ]; then
  say "wrote        T3CODE_PEER_PROXY=1 to $ENV_FILE"
else
  say "unchanged    $ENV_FILE"
fi

report_path_status

if [ "$INSTALL_SERVICE" -eq 0 ]; then
  say "skipped service install (--no-service)"
  exit 0
fi

args=(service install --base-dir "$BASE")
[ "$ALLOW_DOWNGRADE" -eq 1 ] && args+=(--allow-downgrade)
say "running      $VER_DIR/t3 ${args[*]}"
install_status=0
install_out="$("$VER_DIR/t3" "${args[@]}" 2>&1)" || install_status=$?
printf '%s\n' "$install_out"

# A fork prerelease of the installed official base is a downgrade semver-wise. That same-base
# takeover is safe to allow automatically; a different base still needs an explicit decision.
if [ "$install_status" -ne 0 ] && [ "$ALLOW_DOWNGRADE" -eq 0 ]; then
  installed=""
  case "$install_out" in
    *"Refusing to replace t3@"*)
      installed="$(printf '%s\n' "$install_out" | sed -n 's/.*Refusing to replace t3@\([^[:space:]]*\).*/\1/p' | head -1)"
      ;;
  esac
  if [ -n "$installed" ]; then
    case "$VERSION" in
      "$installed"-*)
        say "auto-allowing same-base takeover: $installed -> $VERSION"
        args+=(--allow-downgrade)
        install_status=0
        install_out="$("$VER_DIR/t3" "${args[@]}" 2>&1)" || install_status=$?
        printf '%s\n' "$install_out"
        ;;
    esac
  fi
fi

if [ "$install_status" -ne 0 ]; then
  printf '[t3-proxy] %s\n' "service install exited with code $install_status" >&2
  exit "$install_status"
fi
# A same-version install is a no-op, so a rewritten runtime or service.env would not reach
# the running service without an explicit restart.
case "$install_out" in
  *"already installed"*)
    if [ "$runtime_changed" -eq 1 ] || [ "$env_changed" -eq 1 ]; then
      say "restarting   runtime or service.env changed under an already installed version"
      "$VER_DIR/t3" service restart --base-dir "$BASE"
    fi
    ;;
esac
"$VER_DIR/t3" service status --base-dir "$BASE"
