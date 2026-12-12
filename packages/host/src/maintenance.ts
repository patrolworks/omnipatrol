/** Sandboxes no unreleased execution owns. The database copy is the deploy's `pg_dump`. */

import { checkSandbox } from "./forge/local/code.ts";
import type { AgentRuntime } from "./runtime/types.ts";
import type { Store } from "./store/store.ts";

export async function findOrphans(runtime: AgentRuntime, store: Store): Promise<string[]> {
  const owned = new Set(
    (await store.executions()).flatMap((execution) =>
      execution.sandbox && execution.released_at == null ? [execution.sandbox] : [],
    ),
  );
  for (const row of await unreleasedChecks(store)) owned.add(checkSandbox(row.id));
  const sandboxes = await runtime.sandboxes();
  return sandboxes
    .map(([name]) => name)
    .filter((name) => !owned.has(name))
    .sort();
}

async function unreleasedChecks(store: Store): Promise<{ id: string; state: string }[]> {
  return store.q.all<{ id: string; state: string }>("SELECT id, state FROM local_checks WHERE released_at IS NULL");
}

export async function releaseChecks(runtime: AgentRuntime, store: Store): Promise<void> {
  await store.q.run(
    "UPDATE local_checks SET state = 'infra' WHERE state = 'pending' AND deadline_at <= ? RETURNING 1",
    new Date(store.now() * 1000),
  );
  for (const check of await unreleasedChecks(store)) {
    if (check.state === "pending") continue;
    await runtime.delete(checkSandbox(check.id));
    await store.q.run("UPDATE local_checks SET released_at = ? WHERE id = ?", new Date(store.now() * 1000), check.id);
  }
}
