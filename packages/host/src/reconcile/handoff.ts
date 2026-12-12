/** What the review of the approved Spec or Plan found, handed to the next phase inside the same card. Local, never indexed. */

import { loadScoreReceipt, producerOf, reviewerOf } from "@omnipatrol/kernel";
import { identityNames, redactIdentity } from "../plugin/index.ts";
import { finishStepContext, startStepContext, stepContextOf } from "../store/plan-context.ts";
import { type Artifact, type Card, newArtifact } from "../store/rows.ts";
import { redact } from "../tracepatrol/redact.ts";
import { artifactText, type Bridge, encode } from "./context.ts";

const SEVERITY = { blocking: 0, major: 1, minor: 2 } as const;
const MAX_POINTS = 3;
const MAX_SUMMARY = 500;

/**
 * Up to three anchored findings of the winner's accepted review, ordered by severity. A finding whose location is not a
 * line range inside the approved file is dropped. Null when nothing is left, or when the selection does not stand.
 */
export async function handoffArtifact(
  bridge: Bridge,
  item: Card,
  stage: "plan" | "build",
  approved: Artifact,
): Promise<Artifact | null> {
  const phase = stage === "plan" ? "Spec" : "Plan";
  const selection = await bridge.store.winner(item.card_id, phase);
  if (!selection?.winner_execution_id || approved.execution_id !== selection.winner_execution_id) return null;
  const review = (
    await bridge.store.round(item.card_id, selection.generation, reviewerOf(phase), selection.attempt)
  ).find((row) => row.slot === selection.winner_slot && row.state === "accepted");
  const receipt = review && (await bridge.store.receiptOf(review.execution_id));
  if (!receipt || receipt.invalidated_at != null) return null;
  const score = loadScoreReceipt(receipt.result_json);
  if (score.status !== "scored") return null;
  const lineCount = artifactText(approved.data).split("\n").length;
  const names = identityNames(
    await bridge.store.round(item.card_id, selection.generation, producerOf(phase), selection.attempt),
  );
  const points = score.findings
    .flatMap(({ location, summary, severity }) => {
      const match = /^(spec|plan)\.md:(\d+)(?:[-–](\d+))?$/.exec(location?.trim() ?? "");
      if (!match || match[1] !== approved.kind) return [];
      const start = Number(match[2]);
      const end = Number(match[3] ?? start);
      if (start < 1 || end < start || end > lineCount) return [];
      const text = redactIdentity(redact(summary), names).replace(/\s+/g, " ").slice(0, MAX_SUMMARY);
      return [{ severity, text: `- ${match[0]} — ${text}` }];
    })
    .sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  const lines = [...new Set(points.map(({ text }) => text))].slice(0, MAX_POINTS);
  if (lines.length === 0) return null;
  const heading = `# Feedback on the approved ${phase}\n\nSelection: ${selection.selection_id}\n\n`;
  return newArtifact(item.card_id, null, "handoff", encode(`${heading}${lines.join("\n")}\n`));
}

/** Computed once per attempt, before the first dispatch, so every producer slot and every retry reads the same file. */
export function handoffInput(
  bridge: Bridge,
  item: Card,
  stage: "plan" | "build",
  approved: Artifact | null,
): Promise<Artifact | null> {
  // Two slots of the same attempt dispatch together: they share one artifact and one pinned row.
  const key = JSON.stringify(["handoff", item.card_id, item.generation, stage, item.cursor.attempt]);
  const existing = bridge.contextQueries.get(key);
  if (existing) return existing;
  const pending = lookup(bridge, item, stage, approved).finally(() => bridge.contextQueries.delete(key));
  bridge.contextQueries.set(key, pending);
  return pending;
}

async function lookup(
  bridge: Bridge,
  item: Card,
  stage: "plan" | "build",
  approved: Artifact | null,
): Promise<Artifact | null> {
  const { store } = bridge;
  const saved = await stepContextOf(store, item, stage, "", "handoff");
  if (saved) return saved.outcome === "ready" && saved.artifact_id ? await store.getArtifact(saved.artifact_id) : null;
  if (!approved || !(await startStepContext(store, item, stage, "", "handoff", "unavailable"))) return null;
  const artifact = await handoffArtifact(bridge, item, stage, approved);
  await finishStepContext(store, item, stage, "", "handoff", artifact ? "ready" : "empty", artifact);
  return artifact;
}
