# Plan comparison with ContextPatrol

Start with one issue about database reads (case 9) and another about resuming after quota (case 21). Make one pair per
issue.

1. Use an OpenShell gateway and **test** model accounts. Prepare an isolated database per case with a single issue,
   keeping its number, title and body. The configuration must point to a test repository with the commit that will be
   the checkout. Use `handoff: manual`, `enabled_through: Plan` on the active workflow and keep the same candidate and
   reviewer selection in the pair. Disable memory and telemetry. Run until Spec has a winning selection and the issue is
   in `awaiting_approval`. Stop the process with the sandboxes released and save the database at that point.
2. Keep the same test `omnipatrol.yaml`, profiles and rubric during the pair. Register the repository in the MCP and point
   `CONTEXTPATROL_MIRRORS` to `<new-output-folder>/on/mirrors`. The bridge creates that directory on the first fetch.
   Configure `context.url` and load the credential through `context.secret_env`.
3. Run in the bridge checkout, in a terminal with the test secrets loaded.

   ```sh
   bun run compare:plan-context --real /test/omnipatrol.yaml postgres://patrol@127.0.0.1/comparison_seed 9 /test/comparison-9
   bun run compare:plan-context --real /test/omnipatrol.yaml postgres://patrol@127.0.0.1/comparison_seed 21 /test/comparison-21
   ```

The script creates one database per condition, locally approves the same Spec selection and uses the real harnesses
for Plan and review. The run stops at Plan's final decision. The reader uses the issue snapshot and the comments and
labels are local to the trial. Besides the exclusive state folder, the only configuration difference between the two
copies is `context.enabled`. The order is off, on.

Open `comparison.json` to compare first-attempt approval, findings of the coverage category and gate reasons, Plan
attempts, candidate and reviewer input tokens, and time to decision in milliseconds. The report includes the checkout
SHA, the hashes of the Spec, the rubric and `codebase.md` per attempt. A missing artifact appears as a null hash and
comes with the persisted result. `valid: false` means context was missing in an enabled attempt or there was a
divergence in SHA, rubric, harness or model. Check the token fields when interpreting the results. The databases and
reports stay in the output folder.

## CI with a simulated harness

The `plan-context-comparison` job compares Plan and Build. It runs the off and on conditions in isolated databases with
simulated cases inspired by cases 9 and 21. The harness uses a Spec and fixed answers, independent of the issues' real
content. It validates SHA, Spec, rubric, harness, model and the artifact's presence before publishing
`plan-context-simulated-comparison`. The report includes approval, coverage findings, attempts, simulated tokens,
simulation latency and hashes. Those numbers verify the measurement flow. To compare model performance, run the script
above in a test environment.

Context is also delivered to Build candidates. Each round queries using the candidate's checkout SHA, the approved Spec
and Plan. Candidates with the same SHA share the query. When rework starts from different commits, each SHA gets its own
result. Failures are recorded and Build proceeds with its previous inputs.

Reviewers can also ask for typed context: in `contexts`, use `memory`, `codebase` and/or `repo`. The artifact is pinned
by stage, attempt and SHA, so the same query holds for every candidate of the round and survives a restart; old history
with a `context` artifact appears as Codebase.
