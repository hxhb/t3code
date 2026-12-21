#!/bin/sh
# Installs this fork from npm in one command, then hands the boot service to it.
#
#   curl -fsSL https://unpkg.com/@ahzknarf/t3code/dist/install.sh | sh
#   curl -fsSL https://unpkg.com/@ahzknarf/t3code/dist/install.sh | sh -s -- --port 3773
#
# Env overrides: T3CODE_FORK_PACKAGE, T3CODE_VERSION, T3CODE_HOME, T3CODE_BIN_DIR,
# T3CODE_NODE, T3CODE_HOST, T3CODE_PORT, T3CODE_NO_SERVICE=1, ONNXRUNTIME_NODE_INSTALL
# (default: skip). Extra arguments are passed straight to t3-proxy and win over the
# env-derived ones (the proxy takes the last value).
set -eu

PKG="${T3CODE_FORK_PACKAGE:-@ahzknarf/t3code}"
VERSION="${T3CODE_VERSION:-latest}"
NO_SERVICE="${T3CODE_NO_SERVICE:-0}"
# onnxruntime-node's postinstall aborts on an HTTP 302 redirect, so skip its binary download.
ONNXRUNTIME_INSTALL="${ONNXRUNTIME_NODE_INSTALL:-skip}"

say() { printf '[install-fork] %s\n' "$*"; }
die() { printf '[install-fork] %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "node is not on PATH. Install Node >= 22.16, then retry."
command -v npm >/dev/null 2>&1 || die "npm is not on PATH. Install npm (it ships with Node), then retry."
command -v bash >/dev/null 2>&1 || die "bash is not on PATH; the t3-proxy takeover needs bash."

node_version="$(node --version 2>/dev/null || true)"
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 16) ? 0 : 1);' 2>/dev/null; then
  die "Node ${node_version:-unknown} is too old; this fork needs Node >= 22.16. Install a newer Node and retry."
fi

npm_version="$(npm --version 2>/dev/null || true)"
npm_major="$(printf '%s' "$npm_version" | sed 's/^v//' | cut -d. -f1)"
case "$npm_major" in
  ''|*[!0-9]*) npm_major=0 ;;
esac

# npm 11 runs dependency lifecycle scripts only when named; older npm rejects the flag.
allow_scripts=""
if [ "$npm_major" -ge 11 ]; then
  allow_scripts="koffi,node-pty,onnxruntime-node"
elif npm install --help 2>/dev/null | grep -q -- '--allow-scripts'; then
  allow_scripts="koffi,node-pty,onnxruntime-node"
fi

say "installing   $PKG@$VERSION (npm $npm_version)"
if [ -n "$allow_scripts" ]; then
  ONNXRUNTIME_NODE_INSTALL="$ONNXRUNTIME_INSTALL" \
    npm install -g "$PKG@$VERSION" "--allow-scripts=$allow_scripts"
else
  say "npm $npm_version has no --allow-scripts; installing without it"
  ONNXRUNTIME_NODE_INSTALL="$ONNXRUNTIME_INSTALL" npm install -g "$PKG@$VERSION"
fi

npm_root="$(npm root -g 2>/dev/null || true)"
[ -n "$npm_root" ] || die "npm root -g returned nothing."
proxy_script="$npm_root/$PKG/dist/t3-proxy.sh"
[ -f "$proxy_script" ] || die "$proxy_script is missing after installing $PKG@$VERSION."

# Environment options are defaults; the caller's own arguments stay last and win.
if [ "$NO_SERVICE" = "1" ]; then set -- --no-service "$@"; fi
if [ -n "${T3CODE_PORT:-}" ]; then set -- --port "$T3CODE_PORT" "$@"; fi
if [ -n "${T3CODE_HOST:-}" ]; then set -- --host "$T3CODE_HOST" "$@"; fi
if [ -n "${T3CODE_NODE:-}" ]; then set -- --node "$T3CODE_NODE" "$@"; fi
if [ -n "${T3CODE_BIN_DIR:-}" ]; then set -- --bin-dir "$T3CODE_BIN_DIR" "$@"; fi
if [ -n "${T3CODE_HOME:-}" ]; then set -- --base-dir "$T3CODE_HOME" "$@"; fi
set -- --apply "$@"

say "taking over the boot service with $proxy_script"
exec bash "$proxy_script" "$@"
