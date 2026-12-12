#!/bin/sh
# patrol-run starts the CLI with sh -c, which does not read /etc/profile.d. The
# session file has to exist before the binary. The ELF lives in libexec: that
# process is the one that opens the connection. An API key would select a
# different login, so it is dropped before exec.
/usr/local/bin/agy-auth
unset GEMINI_API_KEY GOOGLE_API_KEY
exec /usr/local/libexec/agy "$@"
