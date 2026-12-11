/** Fitness rule: what Patrol emits never names a backend. */

import { expect, test } from "bun:test";
import { evaluationRecords } from "./evaluations.ts";
import { memorySpans } from "./memory-records.ts";
import { metricsBatch } from "./metrics.ts";
import { executionSpan, workflowSpan } from "./traces.ts";
import type { ExecutionView, SelectionView } from "./types.ts";

const BACKEND_PREFIXES = ["langfuse.", "hindsight."];

/** Every OTLP attribute key in a payload that starts with a backend name. */
function backendKeys(payload: unknown): string[] {
  if (Array.isArray(payload)) return payload.flatMap(backendKeys);
  if (payload === null || typeof payload !== "object") return [];
  const { key } = payload as { key?: unknown };
  const own = typeof key === "string" && BACKEND_PREFIXES.some((prefix) => key.startsWith(prefix)) ? [key] : [];
  return [...own, ...Object.values(payload).flatMap(backendKeys)];
}

const execution: ExecutionView = {
  execution_id: "e-1",
  card_id: "o/r#1",
  repo: "o/r",
  issue_number: 1,
  generation: 1,
  stage: "spec",
  attempt: 1,
  slot: "A",
  infra_retry: 0,
  state: "accepted",
  result_status: "succeeded",
  harness: "claude",
  model: "m",
  effort: "high",
  profile_hash: "p".repeat(64),
  config_hash: "c",
  inputs: [],
  created_at: 1_000,
  cost_usd: 0.5,
};

const selection: SelectionView = {
  selection_id: "s-1",
  card_id: "o/r#1",
  repo: "o/r",
  issue_number: 1,
  generation: 1,
  phase: "Spec",
  attempt: 1,
  winner_slot: "A",
  winner_execution_id: "e-1",
  rubric_sha256: "r".repeat(64),
  totals: { A: 90 },
  eligible: { A: true },
  reasons: { A: "" },
  tiebreak: null,
  feedback: {},
  created_at: 1_100,
};

test("the rule finds an injected backend key", async () => {
  expect(backendKeys({ attributes: [{ key: "langfuse.x", value: {} }] })).toEqual(["langfuse.x"]);
  expect(backendKeys([{ attributes: [{ key: "hindsight.y", value: {} }] }])).toEqual(["hindsight.y"]);
});

test("no span, note or memory attribute names a backend", async () => {
  const notes = evaluationRecords(
    selection,
    (stage) => (stage === "spec" ? [execution] : []),
    () => [],
  );
  expect(notes.length).toBeGreaterThan(0);
  const lessons = memorySpans("patrol-o_r", [
    { id: "l-1", content: "lesson", context: "patrol", occurred_at: "2026-11-27T00:00:00Z", tags: [], metadata: {} },
  ]);
  const payload = [
    executionSpan(execution, []),
    workflowSpan("o/r#1", 1, "Spec", [execution], [selection]),
    ...notes,
    ...lessons,
    metricsBatch("patrol-o_r", [{ ...execution, input_tokens: 1 }], () => []),
  ];
  expect(backendKeys(payload)).toEqual([]);
});
