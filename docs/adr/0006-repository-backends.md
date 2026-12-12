# Native issues and repository backends

Status: accepted (2026-12-01)

The board keeps the canonical title, body and workflow of a native issue. Creating a card assigns a stable
`P-<n>` ID in the database. A repository with a hosted issue tracker records the publication intent in the same
transaction. The bridge recovers from a lost response by looking for a persistent marker on the tracker before
creating an issue. A separate link records the remote number and URL. Existing cards retain their issue
numbers, rows and workflow history.

A repository chooses its tracker and delivery implementation. The bridge routes issues and code through the
existing ports. GitHub may also expose its Project mirror. Forgejo participates through issues and pull requests,
and the board stores the columns. For local Git, the store serves the issue and the configured branch receives
delivery when it contains the approved commit.

GitHub continues to use its read-only OpenShell provider. For Forgejo and local Git, the host exports a Git
bundle containing the selected commit and its history, then OpenShell verifies the checkout before running the
turn. The bundle avoids exposing forge credentials or mounting the local working tree. The local check command
runs in a separate sandbox without providers, and its result is cached by commit and configuration.
