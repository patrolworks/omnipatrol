#!/bin/sh
# patrol-run starts the CLI with sh -c, which does not read /etc/profile.d. The
# session file has to exist before the binary. The ELF lives in libexec: that
# process is the one that opens the connection.
/usr/local/bin/grok-auth
unset XAI_API_KEY
export GROK_DISABLE_API_KEY_AUTH=1
exec /usr/local/libexec/grok "$@"
