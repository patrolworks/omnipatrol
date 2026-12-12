/** The repository's own instructions, pinned once per round so every slot reads the same bytes. */

import { finishStepContext, startStepContext, stepContextOf } from "../store/plan-context.ts";
import { type Artifact, type Card, newArtifact } from "../store/rows.ts";
import type { Bridge } from "./context.ts";

export { repoInstructions } from "../git/instructions.ts";

export function instructionsInput(bridge: Bridge, item: Card, stage: string, sha: string): Promise<Artifact | null> {
  const key = JSON.stringify(["instructions", item.card_id, item.generation, stage, item.cursor.attempt, sha]);
  const existing = bridge.contextQueries.get(key);
  if (existing) return existing;
  const pending = lookup(bridge, item, stage, sha).finally(() => bridge.contextQueries.delete(key));
  bridge.contextQueries.set(key, pending);
  return pending;
}

async function lookup(bridge: Bridge, item: Card, stage: string, sha: string): Promise<Artifact | null> {
  const saved = await stepContextOf(bridge.store, item, stage, sha, "instructions");
  if (saved)
    return saved.outcome === "ready" && saved.artifact_id ? await bridge.store.getArtifact(saved.artifact_id) : null;
  const read = bridge.publisher.instructions?.bind(bridge.publisher);
  // Committed before the read, so a crash cannot read twice and pin two different texts.
  if (!read || !(await startStepContext(bridge.store, item, stage, sha, "instructions", "unavailable"))) return null;
  try {
    const data = await read(item.repo, sha);
    const artifact = data ? newArtifact(item.card_id, null, "instructions", data) : null;
    await finishStepContext(bridge.store, item, stage, sha, "instructions", artifact ? "ready" : "empty", artifact);
    return artifact;
  } catch (exc) {
    // The repository could not be read now. The round goes on without it, and the outcome stays "unavailable".
    bridge.log.warn("instructions.unavailable", {
      repo: item.repo,
      reason: exc instanceof Error ? exc.message.slice(0, 200) : "unreadable",
    });
    return null;
  }
}
