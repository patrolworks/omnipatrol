#!/bin/bash
# Entry point of what `patrol.module.json` declares: `run` starts the bridge, `api` the HTTP API, and `lifecycle <action>`
# is what the deploy runs around an upgrade. Secrets come from a private file, and the environment is minimal.
# Nothing here names an operating system: the private file is read by `scripts/secrets.ts`, which checks its mode and owner
# on any platform, and every path is one a POSIX shell and the bun found above understand.
set -euo pipefail
# The physical path: a deploy that repoints the link does not change the files of a process that is already running.
ROOT=$(cd "$(dirname "$0")/../.." && pwd -P)
CONFIG=${PATROL_OMNIPATROL_CONFIG:-$HOME/.config/patrol/omnipatrol.yaml}
SECRETS=${PATROL_OMNIPATROL_SECRETS:-$HOME/.config/patrol/omnipatrol-secrets.env}
BUN=${PATROL_BUN:-$(PATH="$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}" command -v bun)} || true
[ -x "${BUN:-}" ] || { echo "ERROR: bun not found" >&2; exit 78; }
CHILD_PATH="$(dirname "$BUN"):/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if [ -n "$CONFIG" ] && [ -f "$CONFIG" ]; then
  STATE_DIR=$(awk '
    /^runtime:[[:space:]]*$/ { in_rt=1; next }
    in_rt && /^[^[:space:]]/ { in_rt=0 }
    in_rt && /^[[:space:]]+state_dir:[[:space:]]*/ {
      sub(/^[[:space:]]+state_dir:[[:space:]]*/, "", $0)
      sub(/[[:space:]]*#.*$/, "", $0)
      sub(/[[:space:]]+$/, "", $0)
      gsub(/^["'\'']|["'\'']$/, "", $0)
      print
      exit
    }
  ' "$CONFIG" || true)
  case "$STATE_DIR" in
    "~") STATE_DIR="$HOME" ;;
    "~/"*) STATE_DIR="$HOME/${STATE_DIR#??}" ;;
  esac
  if [ -n "$STATE_DIR" ]; then
    CHILD_PATH="$STATE_DIR/bin:$CHILD_PATH"
  fi
fi

# The `NAME=value` lines a service reads, after the private file's mode and owner are checked. A secret never becomes an
# argument of this script nor a line of what it prints.
lines=()
fill_lines() {
  local printed
  printed=$("$BUN" "$ROOT/scripts/secrets.ts" "$SECRETS" "$@") || exit 78
  lines=()
  while IFS= read -r line; do
    if [ -n "$line" ]; then lines+=("$line"); fi
  done <<< "$printed"
}
read_secrets() {
  fill_lines "$@"
}
read_secrets_except() {
  fill_lines --except "$@"
}

cd "$ROOT"
if [ "${1:-}" = "configure" ]; then
  exec env -i HOME="$HOME" USER="$(id -un)" PATH="$CHILD_PATH" LC_ALL=en_US.UTF-8 \
    "$BUN" "$ROOT/scripts/configure.ts"
fi
if [ "${1:-}" = "pending" ]; then
  exec env -i HOME="$HOME" USER="$(id -un)" PATH="$CHILD_PATH" LC_ALL=en_US.UTF-8 \
    PATROL_OMNIPATROL_CONFIG="$CONFIG" PATROL_OMNIPATROL_SECRETS="$SECRETS" \
    "$BUN" "$ROOT/scripts/install/credentials.ts" --pending
fi
if [ "${1:-}" = "setup" ]; then
  exec env -i HOME="$HOME" USER="$(id -un)" PATH="${PATH:-$CHILD_PATH}" TERM="${TERM:-xterm-256color}" LC_ALL=en_US.UTF-8 \
    PATROL_OMNIPATROL_CONFIG="$CONFIG" PATROL_OMNIPATROL_SECRETS="$SECRETS" \
    "$BUN" "$ROOT/scripts/install/credentials.ts" --setup
fi
if [ "${1:-}" = "api" ]; then
  [ -n "${PATROL_OMNIPATROL_PORT:-}" ] || { echo "ERROR: PATROL_OMNIPATROL_PORT must be set" >&2; exit 78; }
  PATROL_OMNIPATROL_HOST=${PATROL_OMNIPATROL_HOST:-127.0.0.1}
  # The API reads its own database and the two credentials the deploy pairs with the shell, and nothing else.
  if [ -f "$SECRETS" ]; then
    read_secrets PATROL_OMNIPATROL_READ_TOKEN PATROL_OMNIPATROL_OPERATOR_TOKEN PATROL_OMNIPATROL_DATABASE_URL
  fi
  exec env -i HOME="$HOME" USER="$(id -un)" PATH="$CHILD_PATH" LC_ALL=en_US.UTF-8 \
    PATROL_OMNIPATROL_CONFIG="$CONFIG" PATROL_OMNIPATROL_HOST="$PATROL_OMNIPATROL_HOST" PATROL_OMNIPATROL_PORT="$PATROL_OMNIPATROL_PORT" \
    ${lines[@]+"${lines[@]}"} "$BUN" "$ROOT/apps/api/src/server/main.ts"
fi
if [ "${1:-}" = "lifecycle" ]; then
  shift
  # The lifecycle commands read the database and nothing else from the private file.
  if [ -f "$SECRETS" ]; then
    read_secrets PATROL_OMNIPATROL_DATABASE_URL
  fi
  # The port the deploy gave this module: `verify` asks it, and the API binds it, so both must be the same number.
  exec env -i HOME="$HOME" USER="$(id -un)" PATH="$CHILD_PATH" LC_ALL=en_US.UTF-8 \
    PATROL_OMNIPATROL_CONFIG="$CONFIG" \
    PATROL_OMNIPATROL_PORT="${PATROL_OMNIPATROL_PORT:-}" PATROL_LISTEN_PORT="${PATROL_LISTEN_PORT:-}" \
    ${lines[@]+"${lines[@]}"} "$BUN" "$ROOT/scripts/lifecycle.ts" "$@"
fi
# The bridge cannot run without its secrets; the API can, and says what it has.
if [ ! -f "$SECRETS" ] && [ -n "${PATROL_OMNIPATROL_SECRETS:-}" ]; then
  echo "ERROR: $SECRETS does not exist" >&2
  exit 78
fi
# The bridge reads everything the private file holds but the two credentials of the API: they are not its business.
if [ -f "$SECRETS" ]; then
  read_secrets_except PATROL_OMNIPATROL_READ_TOKEN PATROL_OMNIPATROL_OPERATOR_TOKEN
fi
exec env -i HOME="$HOME" USER="$(id -un)" PATH="$CHILD_PATH" LC_ALL=en_US.UTF-8 \
  PATROL_OMNIPATROL_CONFIG="$CONFIG" ${lines[@]+"${lines[@]}"} "$BUN" "$ROOT/apps/bridge/src/main.ts" "${@:-run}" --config "$CONFIG"
