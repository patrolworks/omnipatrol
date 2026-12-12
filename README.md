# OmniPatrol

A deterministic bridge that takes one issue through Spec → Plan → Build. In each phase, **several candidate agents**
(any combination of harness, model and effort) work in parallel, each in its own OpenShell sandbox; a reviewer from
another vendor gives **per-category scores** to each candidate, blind; the bridge picks the winner by a fixed rule.
OmniPatrol hands the winning commit to **you** to review and integrate, by pull request or by a local Git branch.
OmniPatrol is the backend of this flow: the interface is the Patrol shell (the `patrol` repository), and its browser
requests reach this module only through the shell's proxy to `apps/api`.

- **Architecture and review guide:** [docs/architecture.md](docs/architecture.md) · HTTP API: [docs/api.md](docs/api.md)
- Specification: [SPEC.md](SPEC.md) · Decisions: [docs/adr](docs/adr/README.md)
- Operation: [docs/operations.md](docs/operations.md) · OpenShell: [docs/openshell.md](docs/openshell.md) · Security:
  [docs/security.md](docs/security.md) · Criteria: [docs/acceptance.md](docs/acceptance.md)

| Phase | Candidates (`omnipatrol.example.yaml` default)                        | Reviewer            |
| ----- | --------------------------------------------------------------------- | ------------------- |
| Spec  | Pi `kimi-k3.1-pro` · Claude `claude-opus-5-5`                         | Codex `gpt-6.2-sol` |
| Plan  | Claude `claude-opus-5-5` · OpenCode `opencode-go/deepseek-v4.1-flash` | Codex `gpt-6.2-sol` |
| Build | OpenCode `opencode-go/deepseek-v4.1-flash` · Claude `claude-opus-5-5` | Codex `gpt-6.2-sol` |

## Local installation

Without GitHub: a `omnipatrol.yaml` with `backend: local` repositories, `patrol create <repo> --title ... --body-file ...`,
`patrol start P-1`. The result is a local Git branch. See [Installation](#installation).

## Optional integrations

GitHub (issues, pull requests and the Project as a mirror) and Forgejo are wired per repository in `repos.<r>.backend`.
Without them, nothing changes in the local core.

## Personas

The agents (analyst, architect, developer and their reviewers) live in open-format plugins, in `plugins/`:
`agents/<persona>/AGENTS.md`, `skills/<skill>/SKILL.md` and a `plugin.json`. A slot chooses the persona with
`agent: <plugin>:<persona>`. How to write a plugin, the isolation per harness and `patrol stats --skills`:
[docs/personas.md](docs/personas.md).

## Another stack

The default image has Node, Bun and Python 3.12. For Go, Java, .NET and others, derive an image from it with the
repository's toolchains and point `repos.<r>.image` at it. The local checks run with what that image has.

## Usage

1. Create the issue.
2. Comment `/start` on it, or run `patrol start owner/repo#n`. The rest is automatic until the PR is ready. Each round
   has a comment with the candidates' progress and, at the end, a scoreboard (scores, tokens, time, winner and
   tie-break).
3. Review and squash merge. Only a confirmed merge of the winning commit becomes **Done**.

Commands on the issue (exact first line, operators only): `/start`, `/approve <selection>`, `/retry`, `/revise <text>`,
`/revise allow-path <glob>`, `/restart spec|plan|build`, `/stop`, `/discard [reason]`; on a card in `Done`, `/deploy`
and `/deploy confirm` (see [deploy](https://github.com/patrolworks/patrol/blob/main/docs/deploy.md)).

`/review` and `/fix` are commands of the **pull request**: write them as the first line of a comment on the pull request,
not on the card issue. The bridge maps the pull request back to its card; on the card issue they only answer where to
write them.

- `/review` asks every provider listed in `repos.<r>.review` (`open-code-review`, `codex-github`) to review the
  commit the card stands on. It never reopens the card, and asking twice for the same commit does nothing.
- `/fix [text]` hands **only the Build winner**, on the commit already published, the text of the command, the findings
  of the providers and every comment written on the pull request since the last build, by inline note, review body or
  conversation, from authors who are operators or have write permission. The pull request goes back to draft when it was ready. With
  nothing to fix, it answers "No review comments since the last build." and reopens nothing.

### `/improve`

`/improve [focus]` asks the `scout` persona for **one** small improvement of a repository, with evidence, and never
changes the code. It is a request of the repository, not of a card: write it in a comment on any issue or pull request
of a card, run `patrol improve owner/repo [--focus <text>]`, or trigger it from the Patrol shell UI (`POST /api/v1/improve`). It needs the repository's
section:

```yaml
repos:
  owner/repo:
    improve:
      agent: patrol-workflow:scout
      harness: claude
      model: <model>
      inputs: [codebase, memory, stats, proposals] # default: all
      max_open: 1 # 1..5 open proposals
      schedule: off # off | weekly
```

The run is read-only: the sandbox has no forge credential, and only `result.json` is read back. A gate in code checks
every piece of evidence (a file and line at the base commit, a document id from `memory.md`, a metric id from
`stats.md`), refuses a duplicate fingerprint and respects `max_open`; a rejected proposal is answered with the exact
reason and creates nothing. An accepted one becomes a card in the Backlog, with origin `proposal`, the fingerprint, the
`patrol:proposal` label where the forge has labels, and the issue body with problem, change, acceptance, evidence, size
and risk. `patrol stats --proposals [--repo <r>]` shows requests, created, refused by reason, accepted, done and
cancelled, with the median time from request to answer.

### Review providers

Each repository lists its providers: `repos.<owner/repo>.review: [open-code-review, codex-github]`. An empty list (the
default) turns `/review` off for it.

- **`open-code-review`** needs the `open_code_review` section. The bridge fetches the two commits of the delivery through
  the repository backend (GitHub, Forgejo or local), runs `ocr` on this machine and posts inline notes and a summary on
  the pull request (a local repository only keeps the findings). It needs the `ocr` binary (OpenCodeReview 1.14.9) and
  the OCR endpoint, token and model in `open_code_review` (the deploy writes them as
  `PATROL_OMNIPATROL_OCR_LLM_URL/TOKEN/MODEL`; a hand-written secrets file may use the unprefixed names); `patrol doctor`
  fails only when the section is present and one of them is missing. The token never enters the repository.
- **`codex-github`** (GitHub backend only) comments `@codex review` and reads back the review of the Codex bot
  (`codex_review.bot_login`) on the same commit.

### Read mode (no GitHub App)

With none of an account's `PATROL_OMNIPATROL_APP_*` secrets set, the account is anonymous and the bridge runs in
read mode: it only syncs the mirrors of the public repositories (anonymous `git fetch`; each mirror's HEAD comes
from `ls-remote --symref`), cards stay off (`cards need a GitHub App`), and no reconciler runs. A partially set
account is a configuration error naming what is missing, and a configured GitHub Project without an App is an
error too. With a complete App set, the behavior is unchanged.

### Creating an issue in Patrol

```sh
patrol create team/app --title "Fix form validation" --body-file issue.md
patrol start P-1
patrol start P-2 fast
patrol show P-1
```

`create` returns the card ID, which enters **Backlog**. Use the returned ID in `start [workflow]` (omitting the name
uses the workflow marked `default: true` in `omnipatrol.yaml`). With `handoff: manual` on that workflow,
review the selection with `patrol show P-1` and use `patrol approve P-1` to proceed. In integrated repositories, the
bridge publishes the issue in the background, records the link and syncs the GitHub Project when it is enabled.

### Typed context in the steps

ContextPatrol is optional. In `omnipatrol.yaml`, configure `contextpatrol.url` and the token in
`contextpatrol.secret_env`, and list the served repositories in `contextpatrol.repositories`. Use
`repos.<owner/repo>.disable_contexts` to turn kinds off for one repository. `patrol doctor` checks `get_codebase` and
`get_documentation` in the enabled repositories.

Each candidate **or reviewer** can choose its step's context kinds with `contexts`:

| Kind       | Origin                                                      | Artifact      |
| ---------- | ----------------------------------------------------------- | ------------- |
| `memory`   | tracepatrol lessons                                         | `memory.md`   |
| `codebase` | `get_codebase` at the step's SHA                            | `codebase.md` |
| `repo`     | `get_documentation` (repository Markdown) at the step's SHA | `repo.md`     |

```yaml
workflows:
  default:
    default: true
    stages:
      Plan:
        candidates:
          - { agent: patrol-workflow:architect, harness: claude, model: claude-opus-5-5, contexts: [memory, codebase] }
          - { agent: patrol-workflow:architect, harness: claude, model: claude-opus-5-5, contexts: [repo] } # another recipe in the same round
        reviewer:
          { agent: patrol-workflow:architecture-reviewer, harness: codex, model: gpt-6.2-sol, contexts: [memory, repo] }
```

Context per agent:

- `contexts` lists what the agent receives (`memory`, `codebase`, `repo`, ...). An empty list delivers no context and
  no memory. Without the key, the agent receives its step's default; reviewers receive no context by default.
- Each kind's artifact is pinned by card, generation, stage, attempt, checkout SHA and kind: candidates and retries of
  the same attempt reuse the same query; a new SHA produces another artifact.
- Set `contexts: []` for a variant without context in the same round. Without context, the work proceeds with the usual
  inputs. See the [comparison guide](docs/plan-context-comparison.md).

The query uses the candidate's SHA, with a deadline of 30 seconds by default and a limit of 12,000 bytes. Each Plan round
shares a single `codebase.md` when there is a result. In Build, candidates with the same checkout SHA share the
corresponding result.

## The board

The board is Patrol's: each piece of work is a card (`P-1`, `P-2`, ...) in a column (`Backlog`, `Spec`, `Plan`, `Build`,
`Done`). A deploy is a request on a card in `Done`; it has no column of its own. `patrol board` lists the cards and the latest requests; `patrol add|start|stop <owner/repo#n>` and
`patrol deploy <P-n> [--confirm]` leave a request that the bridge applies on the next round. The `start`, `stop` and
`deploy` commands also accept the card ID.

A **GitHub Project is optional** (`github.project` in `omnipatrol.yaml`): it shows each card's column, and a move made there
is a request (moving to **Spec** starts; back to **Backlog** cancels; the rest is undone). A deploy is asked on a card in **Done**. Removing the item
from there does not cancel: it comes back on the next column change.

**Repositories of another owner** join the same bridge with their own credential (`github.apps` in `omnipatrol.yaml`, see
`omnipatrol.example.yaml`):

```sh
bun scripts/install.ts install patrol                        # the GitHub App and the Project token of this owner
bun scripts/install.ts install credentials github OTHER     # read token for that owner: patrol-github-other provider
```

In the Project, the item of a repository the token cannot read is left aside, with a warning in the log.

The Project token has only the `project` scope. In a **private repository** it cannot see the issue, so Patrol cannot
include it in the Project: enable the Project's own **Auto-add to project** workflow (with the `is:issue is:open` filter)
or add the issue by hand; Patrol fixes the column afterwards. If the **Item added to project** workflow is on, it must
put the item in **Backlog**, never in a work column: that starts work.

## Installation

```sh
bun scripts/install.ts install server         # the sandbox image and the gateway configuration
bun scripts/install.ts install gateway        # the OpenShell gateway daemon, as the administrator
bun scripts/install.ts install credentials    # one provider per harness, and one real turn to prove it
bun scripts/install.ts install patrol         # the GitHub App, an optional Project token, omnipatrol.yaml and the doctor
bun run doctor                                # PASS, WARN or FAIL per item; --probe runs one real sandbox
```

Each verb takes `--dry-run`, which prints every command instead of running it.

**Requirement of the served repository:** the `required_checks` must run on push in the candidate branches, for
example `on: {pull_request: {}, push: {branches: [main, "patrol/cand/**"]}}`. Without it, no Build candidate passes the
CI check.

The bridge installed as a service, with `/deploy`, is in the [deploy guide](https://github.com/patrolworks/patrol/blob/main/docs/deploy.md).

### Installation with local Git

Use the OpenShell gateway setup and the providers of the chosen harnesses. Copy `omnipatrol.example.yaml` to
`omnipatrol.yaml`, remove the `github` section and configure the repository in the `repos` section. Use a separate
`runtime.state_dir` for an independent installation.

```yaml
repos:
  team/app:
    backend:
      kind: local
      path: /srv/git/app
      branch: main
      checks:
        test: [bun, test]
        lint: [bun, run, lint]
```

The path points to a Git repository with a commit on the configured branch. The checks are argument lists and run in
OpenShell on the candidate commit. Use tools present in the image and dependencies reachable by the sandbox policy.
After `bun install`, validate with `deployment/service/run.sh doctor` and run `deployment/service/run.sh run`. The local
installation needs no GitHub, Forgejo or Projects credentials.

When the card is ready, review the `patrol/issue-P-1` branch. To deliver it, bring the approved commit into the
configured branch, for example with `git merge --ff-only patrol/issue-P-1` from `main`. A regular merge also preserves
the approved commit. A squash creates another commit and the card keeps waiting for the delivery.

### Forgejo extension

Configure the backend in the same `repos` map. The name in `repository` is optional and is used when the ID in Patrol
differs from the name in the instance.

```yaml
repos:
  team/app:
    backend:
      kind: forgejo
      url: https://forgejo.example.com
      repository: products/app
      username: patrol
      token_env: PATROL_OMNIPATROL_FORGEJO_TOKEN
      operators: [alice]
      required_checks: [test]
      draft_prefix: "WIP:"
```

Provide the variable configured in the private file `~/.config/patrol/omnipatrol-secrets.env` (mode `0600`). Use a token of the
named account with administrator access to the repository to query the operators' permissions. The token needs
write access to issues and PRs and push permission on Patrol's branches. The names in `required_checks` match the
status contexts registered by CI in `patrol/cand/**`. `draft_prefix` must match the instance's WIP prefix. Forgejo
integrates issues, comments, branches, checks and PRs. Those cards' columns stay on Patrol's board.
[Forgejo authentication and scopes](https://forgejo.org/docs/v17.0/user/authentication/token-scope/).
[Work-in-progress PR configuration](https://forgejo.org/docs/latest/admin/config-cheat-sheet/#repository---pull-request-repositorypull-request).

To use GitHub in the same bridge, keep the `github` section with the served repositories. Configure `github.project`
if you want to mirror those repositories' cards. Each repository uses a single backend.

## Development

```sh
bun install && bun run check         # typecheck, Biome, tests, build; needs PATROL_TEST_POSTGRES_URL (no network or model keys)
bun run schemas                      # regenerates schemas/*.json from the zod contracts
bun run test:live                    # real OpenShell, GitHub, harnesses and tracepatrol (spends few tokens; variables in docs/acceptance.md)
```

The process: `deployment/service/run.sh once|run|doctor ...` (reads `~/.config/patrol/omnipatrol-secrets.env`, runs `apps/bridge`), and `deployment/service/run.sh api` (runs `apps/api`, on the loopback address the deploy gives it). The commands the deploy runs around an upgrade are `bun scripts/lifecycle.ts install|upgrade|rollback|verify|drain on|off`, declared in `patrol.module.json`.

`patrol once | run | doctor [--probe] | board | create <repo> --title <title> --body-file <file> | add <owner/repo#n> | start|stop <card> | approve <P-n> | deploy <P-n> [--confirm] | status | stats | show <card> | problems | improve <repo> | revise <card> | restart <card> <phase> | review <card> | fix <card> | retry <card> | resend <card> | orphans [--release]` (`<card>` is `P-<n>` or `owner/repo#n`; see `patrol --help` for the exact forms)

## License

MIT. See [LICENSE](LICENSE) and [SECURITY.md](SECURITY.md).
