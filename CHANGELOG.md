# Changes

## 1.0.0

- Local core: cards on its own board (`P-<n>`), Spec → Plan → Build with parallel candidates, blind review and a choice
  by a fixed rule, delivered as a local branch or pull request. No hosting service account needed.
- Optional integrations per repository: GitHub (issues, pull requests, Project as a mirror), Forgejo and PR review.
- A single command catalog (`/start`, `/approve`, `/retry`, `/revise`, `/restart`, `/stop`, `/review`, `/fix`,
  `/deploy`) for comment, CLI and console.
- Console with read access and, with the operator token, writing of requests.
- Telemetry and memory through tracepatrol (contract 1), with an optional destination per repository.
