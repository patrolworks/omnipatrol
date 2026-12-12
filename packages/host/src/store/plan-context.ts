import type { StoreDb } from "./context.ts";
import type { Artifact, Card } from "./rows.ts";

export type ContextOutcome = "disabled" | "unavailable" | "empty" | "ready";

/** The kind a step may pin: the codebase index, the repository snapshot or its instructions at the checkout. */
export type StepContextKind = "codebase" | "repo" | "instructions" | "handoff" | "memory" | "impact";

export function stepContextKey(item: Card, stage: string): [string, number, string, number] {
  return [item.card_id, item.generation, stage, item.cursor.attempt];
}

export async function stepContextOf(
  db: StoreDb,
  item: Card,
  stage: string,
  sha: string,
  kind: StepContextKind,
): Promise<{ outcome: string; artifact_id: string | null } | null> {
  return db.q.get(
    "SELECT outcome, artifact_id FROM step_contexts WHERE card_id = ? AND generation = ? AND stage = ? AND attempt = ? AND commit_sha = ? AND kind = ?",
    ...stepContextKey(item, stage),
    sha,
    kind,
  );
}

/** Commit a fallback before issuing the query so a crash cannot cause a second consultation. */
export async function startStepContext(
  db: StoreDb,
  item: Card,
  stage: string,
  sha: string,
  kind: StepContextKind,
  outcome: "disabled" | "unavailable",
): Promise<boolean> {
  return (
    (await db.q.run(
      `INSERT INTO step_contexts(card_id, generation, stage, attempt, commit_sha, kind, outcome) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT (card_id, generation, stage, attempt, commit_sha, kind) DO NOTHING RETURNING 1`,
      ...stepContextKey(item, stage),
      sha,
      kind,
      outcome,
    )) === 1
  );
}

export async function finishStepContext(
  db: StoreDb,
  item: Card,
  stage: string,
  sha: string,
  kind: StepContextKind,
  outcome: ContextOutcome,
  artifact: Artifact | null,
): Promise<void> {
  await db.tx(async () => {
    if (artifact) await db.putArtifact(artifact);
    await db.q.run(
      "UPDATE step_contexts SET outcome = ?, artifact_id = ? WHERE card_id = ? AND generation = ? AND stage = ? AND attempt = ? AND commit_sha = ? AND kind = ?",
      outcome,
      artifact?.artifact_id ?? null,
      ...stepContextKey(item, stage),
      sha,
      kind,
    );
  });
}
