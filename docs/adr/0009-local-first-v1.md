# Local first

Status: accepted

The local core is the product. A card goes from Backlog through Spec, Plan and Build to a branch on this machine, with
no account on any hosting service. Everything else is an integration that can be left out.

## Decisions

- **Every integration is a port with a null implementation.** Issues, code, mirror, review providers, memory,
  telemetry and context each sit behind a port. The `local` backend implements them with the board and git; `github`
  and `forgejo` implement them against a hosted tracker. The backend is assembled in one place (`forge/open.ts`).
- **Typed step contexts, no old flags.** An agent lists the contexts it receives (`memory`, `codebase`, `repo`, ...).
  An empty list delivers none and an omitted one delivers the defaults of its step. Only the typed list exists.
- **One schema, one `meta`.** A single numbered migration creates the schema. `meta` stores the instance name and an
  epoch, so session ids (`<instance>-<epoch>/P-<n>`) never repeat across databases and a state directory cannot be
  used by another instance by accident.
- **One command catalog.** `add`, `start`, `approve`, `retry`, `revise`, `allow-path`, `restart`, `stop`, `review`,
  `fix`, `deploy` and `deploy-confirm` are parsed and validated in the kernel. A comment, the CLI and the console all
  end in the same `runCommand`, so a card is fully operable without comments.
- **The console writes only requests.** It has a second connection that inserts into `board_requests` and reads it
  back. The bridge applies each request on its next turn, with the rules of a comment. Writing needs an operator token
  and the `X-Patrol-Request: 1` header; the read token is refused.

## Considered

- **The console writing straight into the card tables.** Refused: it breaks the invariant that a request from the
  machine never writes to the card. Only the bridge process changes a card, so every change has one author and one
  order.
- **Keeping the old context flags beside the typed list.** Refused: two ways to say the same thing, and a card could
  not tell which one produced its inputs.
