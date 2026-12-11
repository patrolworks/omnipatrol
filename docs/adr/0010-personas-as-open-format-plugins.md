# Personas as open-format plugins

Status: accepted

## Context

The personas were a folder per agent with a YAML file and a skill, read by one loader. Each harness CLI has its own idea
of plugins, skills and instruction files, and none of them is shared by all six harnesses the Patrol drives.

## Decision

- **A plugin is a directory with `agents/` and `skills/`**, in formats that are open and that no vendor owns: an agent is
  `agents/<name>/AGENTS.md` (the AGENTS.md standard), a skill is `skills/<name>/SKILL.md` (the Agent Skills standard),
  and `plugin.json` is a neutral, strict manifest that lists each agent's skills.
- **Delivery is by file, the same for every harness.** The task carries the agent's instructions and an index of its
  skills; the skill files are staged in the sandbox and the agent reads them when a part of the work matches. This keeps
  the six harnesses equal, lets the Patrol hash the whole bundle with the execution, and works with the restricted
  tools of the sandbox. The native mechanism of each CLI is not used now.
- **The repository's own instructions are data.** They arrive as the pinned input `repo-instructions.md`, under the rule
  that inputs are untrusted. Each adapter turns off the CLI's own discovery where a flag exists, and declares what it
  could not turn off.
- **Left out:** vendor folders, `commands/`, `hooks/` and MCP configuration. A plugin may hold them; the Patrol ignores
  them, never runs them and never hashes them, and `doctor` warns.

## Later

A native adapter per harness can be generated from the same directory: the same `AGENTS.md` and `SKILL.md` files, laid
out the way each CLI expects, with the manifest translated. Nothing in the format has to change for that.

## Consequences

- A persona is one hash. Editing a skill changes the persona, so the scoreboard does not mix versions.
- A team can add a persona or a skill by adding files, and share a plugin without sharing the Patrol.
- The agent chooses which skills to read, so `skills_used` is a claim, not proof. It is recorded and counted, and
  names outside the bundle are dropped.
- A harness without a discovery switch may still read the repository's instruction files. The live check in
  `docs/personas.md` says which ones.
