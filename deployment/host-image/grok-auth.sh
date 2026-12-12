#!/bin/sh
# /etc/profile.d and the wrapper: write ~/.grok/auth.json with the OpenShell marker.
# No exit: a login shell sources this file. The refresh token stays in the gateway.
# No refresh_token in the file: the CLI would refresh itself, and the marker is not a grant.
home=${HOME:-/sandbox}
case "${GROK_AUTH_ACCESS_TOKEN:-}" in
  openshell:resolve:*)
    if [ ! -e "$home/.grok/auth.json" ]; then
      mkdir -p "$home/.grok"
      ( umask 077; GROK_AUTH_HOME=$home python3 - << 'PY'
import json, os

home = os.environ["GROK_AUTH_HOME"]
token = os.environ["GROK_AUTH_ACCESS_TOKEN"]
# Public OIDC client of grok 1.0.98. The CLI addresses the session as issuer::client.
# grok 1.0.98 rejects the file without create_time and user_id. user_id is a
# parse field, not a credential: a nil id is enough and the real account id
# stays out of the image. No refresh_token: the CLI would refresh inside the VM.
client = "b1a00492-073a-47ea-816f-4c329264a828"
body = {
    f"https://auth.x.ai::{client}": {
        "key": token,
        "auth_mode": "oidc",
        "oidc_issuer": "https://auth.x.ai",
        "oidc_client_id": client,
        "create_time": "2026-12-03T00:00:00.000000Z",
        "expires_at": "2099-01-01T00:00:00.000Z",
        "user_id": "00000000-0000-0000-0000-000000000000",
    }
}
path = os.path.join(home, ".grok", "auth.json")
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as handle:
    json.dump(body, handle)
PY
      )
    fi ;;
esac
