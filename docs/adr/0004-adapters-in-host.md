# Adapters together in `host`

Status: accepted (2026-11-28)

The standard puts each vendor in its own package. Patrol is one process with one composition, and its adapters
(GitHub, OpenShell, the harness CLIs, PostgreSQL, tracepatrol) are only composed there. They stay as folders of
`packages/host`. The kernel keeps three files that read or write files themselves; a test lists them, and the list may
only shrink. Revisit this if a second process needs one of the adapters.
