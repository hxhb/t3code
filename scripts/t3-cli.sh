#!/bin/sh
# npm bin entry for t3: run the runtime t3-proxy pinned, else this package's bundled CLI.
set -eu

# Resolve this script through symlinks with readlink alone: -f is GNU-only, and npm links
# bin entries, so $0 is usually a symlink into the package.
SELF=$0
hops=0
while [ -L "$SELF" ] && [ "$hops" -lt 40 ]; do
  link=$(readlink "$SELF")
  case $link in
    /*) SELF=$link ;;
    *) SELF=$(dirname "$SELF")/$link ;;
  esac
  hops=$((hops + 1))
done
SELF_DIR=$(CDPATH= cd -P "$(dirname "$SELF")" && pwd -P)
# $0 can climb through `..`, so the comparison below uses resolved paths, not the strings as typed.
SELF_REAL="$SELF_DIR/$(basename "$SELF")"

STATE_FILE=${XDG_CONFIG_HOME:-$HOME/.config}/t3-proxy/active-runtime

# The takeover record is a path, not shell code: read one line and never source it.
if [ "${T3CODE_PROXY_BYPASS_TAKEOVER:-0}" != 1 ] && [ -f "$STATE_FILE" ] && [ -r "$STATE_FILE" ]; then
  runtime=
  IFS= read -r runtime <"$STATE_FILE" || true
  if [ -n "$runtime" ] && [ -x "$runtime" ]; then
    resolved=$runtime
    runtime_hops=0
    while [ -L "$resolved" ] && [ "$runtime_hops" -lt 40 ]; do
      runtime_link=$(readlink "$resolved")
      case $runtime_link in
        /*) resolved=$runtime_link ;;
        *) resolved=$(dirname "$resolved")/$runtime_link ;;
      esac
      runtime_hops=$((runtime_hops + 1))
    done
    resolved_dir=$(CDPATH= cd -P "$(dirname "$resolved")" && pwd -P)
    resolved_real="$resolved_dir/$(basename "$resolved")"
    [ "$resolved_real" = "$SELF_REAL" ] || exec "$runtime" "$@"
  fi
fi

exec node "$SELF_DIR/bin.mjs" "$@"
