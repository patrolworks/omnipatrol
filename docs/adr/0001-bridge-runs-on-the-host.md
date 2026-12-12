# The bridge runs on the host

Status: accepted (2026-11-26)

The engineering standard runs the application in a container. Patrol's bridge calls the OpenShell CLI on the host, and containers on macOS cannot reach the gateway's loopback. The bridge, the API and the local UI share one host process. Sandboxes stay in OpenShell. This is not a hosting offer for other people.
