# Security

## Boundaries

| Boundary                                      | Who enforces it                                                                                                                                               | Checked by                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| The agent's filesystem, processes and network | OpenShell (microVM, Landlock `hard_requirement`, L7 policy `enforce`)                                                                                         | `packages/host/src/live/openshell.live.test.ts` (real)                            |
| The sandbox does not talk to the host         | `policy.yaml` without `host.openshell.internal`; the bridge reads events and files through `openshell sandbox exec/download`                                  | Test "the policy opens no host port and only read-only registries for bun and uv" |
| Repository dependencies                       | `package_registries`: GET on `registry.npmjs.org`, `pypi.org` and `files.pythonhosted.org`, only for `/usr/local/bin/bun` and `/usr/local/bin/uv`             | The same test                                                                     |
| Model keys outside the sandbox                | OpenShell providers (markers only; the gateway swaps them)                                                                                                    | `packages/host/src/live/harness.live.test.ts` (real)                              |
| Writing to GitHub                             | The bridge only: GitHub App for repos, `project` token for the Project, when configured                                                                       | Real script (`docs/acceptance.md`)                                                |
| Commit and push                               | `packages/host/src/git/publisher.ts`: temporary index in a bare repo, without worktree, hooks, filters or symlinks; only `patrol/cand/*` and `patrol/issue-N` | Tests with real git                                                               |
| Published winner = winner that passed CI      | the publisher compares the commit's tree hash with the candidate branch's                                                                                     | "publish refuses a different tree"                                                |
| Decision                                      | `packages/kernel` (`workflow`, `rounds`, `scoring`, `gates`): pure functions; the reviewer only gives scores                                                  | Table tests                                                                       |
| Blind review                                  | harness, model and vendor names replaced by `[omitted]` in the reviewer's inputs; identities only on the scoreboard, after the choice                         | "a reviewer does not see who wrote the candidate"                                 |
| Merge                                         | Nobody in Patrol: there is no merge operation in the code                                                                                                     | "the bridge never merges"                                                         |

## Permissions in non-interactive mode

Nobody answers approval requests mid-turn, so each CLI gets a fixed rule (`packages/host/src/harness/<cli>/`):

- **claude:** `--allowedTools Bash,Read,Edit,Write,Glob,Grep` and `--disallowedTools WebFetch,WebSearch`; the rest is denied.
- **opencode:** `opencode.json` with `bash`/`edit` allowed and `webfetch`, `external_directory`, `doom_loop` denied.
- **codex:** `codex exec -s danger-full-access` (Codex's `bwrap` does not work inside the VM) with execpolicy rules in
  `/sandbox/.codex/rules/patrol.rules` that forbid `git push`, `git remote`, `gh`, `curl`, `wget`, `ssh`, `scp`, `nc`.
- **pi:** no permission system.
- **grok:** `--permission-mode dontAsk` with `--allow` only for `Bash`, `Read`, `Edit`, `Write`, `Glob` and `Grep`;
  `--disable-web-search` and `--no-subagents`. No `--yolo`, `--always-approve` or `bypassPermissions`.
- **agy:** `--mode accept-edits` and `toolPermission: always-proceed` in the sandbox's `settings.json`, with denial of
  `git push`, `git remote`, `gh`, `curl`, `wget`, `ssh`, `scp`, `nc`, web and MCP. No `--dangerously-skip-permissions`.

In all of them the VM, Landlock and OpenShell's denied network still apply. None uses `--dangerously-*`, `--yolo` or
`--auto` (test "argv has no bypass and puts the prompt on the command").

## Only instructed, not enforced

- Reviewers not editing files: a local edit is possible and discarded with the sandbox.
- Following the skill and the format: the bridge rejects an invalid result (candidate failure, repeated up to the limit),
  but does not force behavior.
- A reviewer that reads old issue comments may see identities from earlier rounds (the scoreboard is published).

## Accepted risks

- Codex with a ChatGPT account, only in private repos, up to three simultaneous sessions (`limits.codex: 3`, so the
  reviews of one phase run together).
- FileVault off: the secrets sit on disk, protected only by 0600 permissions.
- Candidate branches exist on GitHub while the Build phase runs (CI needs them); they are deleted on the choice, on
  cancellation and on merge.
- A malicious repository could use the sandbox's accesses during the turn: own repos only.
- A malicious package in a registry: the candidate's `bun install`/`uv sync` runs install scripts inside the VM, which
  still has no host, no real credential and no write access to GitHub. The lockfiles (`bun.lock`, `uv.lock`) pin the
  versions.

## Secrets

| Where                                            | What                                                                                                                                                                  |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenShell gateway                                | Claude, Codex (with refresh), Ollama, OpenCode Go, Grok (grok.com session, with refresh), Antigravity (the operator's local `agy` session, with refresh), GitHub read |
| `~/.config/patrol/omnipatrol-secrets.env` (0600) | App IDs, `project` token (only with a Project), tracepatrol token (optional), and the two credentials the deploy pairs with the shell                                 |
| `~/.config/patrol/app.pem` (0600)                | GitHub App key                                                                                                                                                        |

The daemon runs with `env -i`: `GH_TOKEN`, `GITHUB_TOKEN` and `SSH_AUTH_SOCK` never reach the bridge, and Git ignores the
Keychain. Harness events go through `redact` before the database and the telemetry. The connection string lives only in `~/.config/patrol/omnipatrol-secrets.env` (0600) and is never logged: the loader and the driver errors carry a redacted label, not the URL.

## Who can ask for work

- A comment counts only if it is from a listed operator, with write permission on the repository, not edited, and written
  after the card exists (or, for `/start`, after the repository's first read).
- Moving a card in the Project counts as a request: whoever can edit the Project can start and cancel work.
- `patrol add|start|stop|retry` on the machine asks for no identity: whoever has access to the account has Patrol.

## Incident

1. `deployment/service/run.sh lifecycle drain on` (stops dispatching) and `/stop` on the issue.
2. `deploy.sh remove omnipatrol` stops the services and keeps the data; `/stop` keeps the card and its work.
3. `patrol orphans --release`. 4. Revoke: GitHub App installation, `project` token, providers (`openshell provider delete`).

## Deploy

Only an operator asks for `/deploy`, in a non-edited comment. The command comes from the machine's `omnipatrol.yaml`; the
request carries only repository, commit, card and confirmation, in variables with a checked format. Patrol's deploy only
installs commits from pull requests that an operator integrated with green checks. The new code is prepared without the
service's environment, but runs as the bridge user and **can read its files**: review before the merge.
