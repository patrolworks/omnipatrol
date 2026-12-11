#!/bin/sh
# /etc/profile.d and the wrapper: write the Antigravity token file with the OpenShell marker.
# No exit: a login shell sources this file. The refresh token stays in the gateway.
# No refresh_token and no account email: the CLI would refresh itself, and the marker is not a grant.
home=${HOME:-/sandbox}
case "${AGY_AUTH_ACCESS_TOKEN:-}" in
  openshell:resolve:*)
    if [ ! -e "$home/.gemini/antigravity-cli/antigravity-oauth-token" ]; then
      mkdir -p "$home/.gemini/antigravity-cli"
      ( umask 077; AGY_AUTH_HOME=$home python3 - << 'PY'
import json, os

home = os.environ["AGY_AUTH_HOME"]
token = os.environ["AGY_AUTH_ACCESS_TOKEN"]
# Expiry is far ahead so the CLI does not try to refresh a marker. The gateway
# refreshes the real access token and swaps it on the way out.
body = {
    "auth_method": "consumer",
    "token": {
        "access_token": token,
        "token_type": "Bearer",
        "expiry": "2099-01-01T00:00:00.000Z",
    },
}
path = os.path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as handle:
    json.dump(body, handle)
PY
      )
    fi ;;
esac
