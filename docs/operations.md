# Operations

What runs, where its state and secrets live, and what to check when something is off. The design is in
[architecture](architecture.md); the OpenShell side is in [openshell](openshell.md).

## What runs

| Service  | What it does                                                                           |
| -------- | -------------------------------------------------------------------------------------- |
| `bridge` | the loop: reads the issues, dispatches candidates, records the rounds, moves the cards |
| `api`    | the HTTP API the Patrol shell proxies                                                  |

Both are declared in `patrol.module.json` (`services`), which is what runs them: `deployment/service/run.sh run` and
`deployment/service/run.sh api`. The deploy names the unit after the module and the service (`omnipatrol-bridge`,
`omnipatrol-api`) and gives the API `PATROL_OMNIPATROL_HOST` and `PATROL_OMNIPATROL_PORT`, the loopback address the shell
proxies. The deploy's own services belong to the `patrol` repository. Nothing else in the module names an address: no
service binds a fixed one, and no file of the configuration carries a host or a port.

## Configuration and secrets

| File                                             | Contents                                                                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.config/patrol/omnipatrol.yaml`               | the module's configuration, validated closed: an unknown key is an error. The example is `omnipatrol.example.yaml`.                                                                                           |
| `~/.config/patrol/omnipatrol-secrets.env` (0600) | `PATROL_OMNIPATROL_APP_ID`, `_APP_KEY_FILE`, `_APP_INSTALLATION`, `_APP_LOGIN`, `_PROJECT_TOKEN`, `_DATABASE_URL`, `_CONTEXT_TOKEN`, `_TRACEPATROL_TOKEN`, `_OCR_LLM_URL`, `_OCR_LLM_TOKEN`, `_OCR_LLM_MODEL`, and the two credentials the deploy pairs with the shell (`_READ_TOKEN`, `_OPERATOR_TOKEN`) |
| `~/.config/patrol/app.pem` (0600)                | the GitHub App private key                                                                                                                                                                                    |
| the state directory of `runtime.state_dir`       | the Git mirrors and the drain flag; the API's credentials are in the secrets file, not here                                                                                                                   |

The deploy writes `PATROL_OMNIPATROL_<NAME>`; `run.sh` loads the whole file into the process environment, so keep it to
those names. A secret never goes to an argument or a log. A secret never goes to an argument or a log.

## Ports

| Process | Default | Notes |
| --- | --- | --- |
| API | 127.0.0.1:3204 | read token for `GET`, operator token + `X-Patrol-Request: 1` for writes |
| shared PostgreSQL | 127.0.0.1:5432 | the deploy owns the instance and backups |
| OpenShell gateway | loopback | the bridge calls the CLI; no module port |

The bridge has no listener: it writes PostgreSQL and the API reads it. The lifecycle `verify` polls the manifest's
`health.ready` on the port the deploy passes.

## The deploy's lifecycle

The deploy does not know this module: it reads `patrol.module.json` and runs the commands the module declares, at the
installed release. Each one goes through `deployment/service/run.sh lifecycle <action>`, so the environment is the same
minimal one the services get, with the database URL from the private file:

| Action     | What it does                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------ |
| `install`  | applies the migrations of the release (the deploy starts the services after it)                                    |
| `upgrade`  | the same, forward: a migration that already ran is not run again                                                   |
| `rollback` | reports the schema the database keeps; a migration is never undone by going back, and the deploy repoints the code |
| `verify`   | asks the ready route of the manifest (`/health`) on `listen.port`, and fails with what the API answered            |
| `drain`    | takes `on` or `off`: stops dispatching and waits, or resumes. Absent, the deploy drains nothing                    |

`install` and `upgrade` answer with the schema version; `doctor` is the other half, for a person asking what is wrong.
The database copy before an upgrade is the deploy's, by database (`deploy db backup omnipatrol`): the module keeps no
dump format of its own.

## The installation, on Linux and on macOS

`bun scripts/install.ts install <server|gateway|credentials|patrol>` and `doctor` describe what they want; the platform
does it. Everything that names an operating system lives in `scripts/install/platform/`, and a test fails when a platform
word appears anywhere else of `scripts/`:

| What                                              | macOS                                                               | Linux                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------- |
| the gateway service                               | a system daemon (`com.openshell.gateway`, launchd)                  | a system unit (`com.openshell.gateway.service`, systemd) |
| the container engine                              | `container` (Apple), or `docker` when `PATROL_DOCKER_CLI` names one | `docker`, and `podman` through its docker-compatible CLI |
| the login of a CLI, where the installer reads one | the login keychain (`security`)                                     | no keychain is read: the step says so and stops          |
| the package manager's own gateway service         | retired before ours is installed                                    | nothing to retire                                        |

`auto` resolves by the platform, never by a host name or an OS version. **Only macOS is validated on a real machine**; the
Linux side is generated and tested with fake adapters, and `run.sh` itself was run under GNU bash in a Linux container.

`--dry-run` prints the plan of a step (the unit or the commands, and the paths) and changes nothing; `install gateway
--dry-run` prints the whole unit.

```sh
bun scripts/install.ts install gateway --dry-run
bun scripts/install.ts install server --dry-run
```

### Prepared sandbox images

The sandbox driver prepares one rootfs per image version, several gigabytes each, and does not remove the old ones. Under
`~/.local/state/openshell/` (macOS driver), `install server` keeps the newest two and removes the rest **only when nothing
is running** (no sandbox process and no sandbox folder with anything in it); the driver's own folders, its TLS material
and the sandboxes are never touched. `doctor` warns when the folder passes 20 GiB and names the command:

```sh
bun scripts/install.ts install server   # rebuilds the image and keeps the newest two prepared rootfs
bun scripts/install.ts doctor           # WARN when ~/.local/state/openshell holds more than 20 GiB
```

## Health and diagnosis

```sh
curl -s http://127.0.0.1:3204/health/live   # the process is up
curl -s http://127.0.0.1:3204/health        # the API answers; doctor checks the database and modules
deployment/service/run.sh doctor            # every configured piece, one line each
deployment/service/run.sh doctor --probe    # the same, plus a real sandbox that is created and deleted
```

`doctor` reads the configuration, the GitHub App, the database, the telemetry and memory clients, and the queue limits,
and prints `PASS`, `WARN` or `FAIL` per item. `--probe` spends a few tokens: it creates one sandbox, runs one turn and
deletes it.

## Stopping and draining

```sh
bun scripts/lifecycle.ts drain on    # stops dispatching, and returns when nothing is running
bun scripts/lifecycle.ts drain off   # back to work
deployment/service/run.sh status     # what is running now
```

Drain before touching the OpenShell gateway, the database or a service. A card that is mid-turn keeps its sandbox until
the turn ends; the flag file is the only state of a drain. This is the same command the deploy runs before an upgrade
(`lifecycle.drain` in `patrol.module.json`): `on` gives up after nine minutes, under the ten the deploy allows, and `off`
runs even when the upgrade failed.

## Database

The state lives in one PostgreSQL 17 database, named by `PATROL_OMNIPATROL_DATABASE_URL`. The schema is
`packages/host/src/store/migrations/0001_init.sql`, applied by the shared runner ([database contract](contract.md) and
the `patrol` repository's `contract/database/`).

```sh
bun run db:migrate              # apply the pending migrations to the configured database
bun run --cwd <patrol> deploy db backup omnipatrol   # a dump, by database
bun run --cwd <patrol> deploy db restore omnipatrol <dump>
```

A migration is never edited after it has been applied; a change is the next file. A deploy that touches the schema
asks an operator to confirm, because going back does not undo it.

## Telemetry and memory

Both are optional and live in `tracepatrol`; the bridge degrades without them and records the reason on the card. The
clients are configured in `omnipatrol.yaml` (`tracepatrol`, `contextpatrol`) and read their credentials from the same
secrets file. A `WARN` from `doctor` on telemetry or memory means the module is down, not that the bridge stopped.

## Logs

A service writes to the log file the deploy sets in its unit (`~/.patrol/logs/<label>.log` by default). The bridge logs
one line per event it handles (`execution.dispatched`, `execution.accepted`, `round.recorded`, `work.blocked`), each with
the card, the generation and the execution. Credentials are redacted before they reach a line.
