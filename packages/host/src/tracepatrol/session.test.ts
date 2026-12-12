import { expect, test } from "bun:test";
import { createLogger, LogQueue } from "../log.ts";
import { evaluationRecords } from "./evaluations.ts";
import { memorySpans } from "./memory-records.ts";
import { resource, stringAttr } from "./otlp.ts";
import { sessionId } from "./session.ts";
import { executionSpan } from "./traces.ts";
import type { ExecutionView, SelectionView } from "./types.ts";

const meta = { instance: "m", epoch: "a" };
const session = sessionId(meta, "P-1");

test("two databases of the same instance give different sessions for P-1", async () => {
  expect(sessionId({ instance: "m", epoch: "a" }, "P-1")).not.toBe(sessionId({ instance: "m", epoch: "b" }, "P-1"));
});

test("spans, evaluations, logs and memory records carry the session and patrol.instance", async () => {
  const execution: ExecutionView = {
    repo: "o/r",
    issue_number: 1,
    execution_id: "e-1",
    card_id: "P-1",
    generation: 1,
    stage: "spec",
    attempt: 1,
    slot: "A",
    infra_retry: 0,
    state: "accepted",
    harness: "claude",
    model: "m",
    effort: null,
    profile_hash: "p",
    profile: "agents/analyst",
    config_hash: "c",
    inputs: [],
    created_at: 1,
    result_status: "succeeded",
  };
  const selection: SelectionView = {
    repo: "o/r",
    issue_number: 1,
    selection_id: "s-1",
    card_id: "P-1",
    generation: 1,
    phase: "Spec",
    attempt: 1,
    winner_slot: "A",
    winner_execution_id: "e-1",
    rubric_sha256: "r",
    totals: { A: 1 },
    eligible: { A: true },
    reasons: { A: "" },
    tiebreak: null,
    feedback: {},
    created_at: 2,
  };
  const span = executionSpan(execution, [], meta) as { attributes: { key: string; value: { stringValue?: string } }[] };
  expect(span.attributes.find((item) => item.key === "gen_ai.conversation.id")?.value.stringValue).toBe(session);

  const notes = evaluationRecords(
    selection,
    () => [execution],
    () => [],
    meta,
  );
  expect(notes[0]?.attributes.find((item) => item.key === "gen_ai.conversation.id")?.value).toEqual({
    stringValue: session,
  });

  const queue = new LogQueue();
  createLogger(
    () => {},
    queue,
    () => 1,
    meta,
  ).info("card.noted", { card_id: "P-1", repo: "o/r" });
  const logged = queue.take()[0]?.record.attributes as { key: string; value: { stringValue?: string } }[];
  expect(logged.find((item) => item.key === "gen_ai.conversation.id")?.value.stringValue).toBe(session);

  const lessons = memorySpans(
    "patrol-o_r",
    [
      {
        id: "l-1",
        content: "lesson",
        context: "patrol",
        occurred_at: "2026-12-04T00:00:00Z",
        tags: [],
        metadata: { card_id: "P-1" },
      },
    ],
    meta,
  );
  const lessonAttrs = (lessons[0] as { attributes: { key: string; value: { stringValue?: string } }[] }).attributes;
  expect(lessonAttrs.find((item) => item.key === "gen_ai.conversation.id")?.value.stringValue).toBe(session);

  expect(resource("patrol-o_r", meta.instance).attributes).toContainEqual(stringAttr("patrol.instance", "m"));
});
