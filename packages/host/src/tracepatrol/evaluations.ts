/** Rubric notes as `gen_ai.evaluation.result` log records. Score values are doubles. */

import { producerOf, reviewerOf } from "@omnipatrol/kernel";
import { doubleAttr, type OtlpAttribute, stringAttr } from "./otlp.ts";
import { redact } from "./redact.ts";
import { type SessionMeta, sessionId } from "./session.ts";
import { issueOf, nano, spanId, traceId } from "./traces.ts";
import type { ExecutionView, ScoreView, SelectionView } from "./types.ts";

export type LogRecord = {
  eventName: "gen_ai.evaluation.result";
  timeUnixNano: string;
  traceId: string;
  spanId: string;
  attributes: OtlpAttribute[];
};

function record(
  selection: SelectionView,
  producer: ExecutionView,
  name: string,
  value: number,
  meta: SessionMeta,
  comment = "",
): LogRecord {
  const fields: OtlpAttribute[] = [
    stringAttr("gen_ai.conversation.id", sessionId(meta, selection.card_id)),
    stringAttr("patrol.issue", issueOf(selection)),
    stringAttr("gen_ai.evaluation.name", `${selection.phase.toLowerCase()}.${name}`),
    doubleAttr("gen_ai.evaluation.score.value", value),
  ];
  if (comment) fields.push(stringAttr("gen_ai.evaluation.explanation", redact(comment).slice(0, 500)));
  return {
    eventName: "gen_ai.evaluation.result",
    timeUnixNano: nano(selection.created_at),
    traceId: traceId(selection.card_id, selection.generation),
    spanId: spanId(producer.execution_id),
    attributes: fields,
  };
}

export function evaluationRecords(
  selection: SelectionView,
  round: (stage: ExecutionView["stage"]) => ExecutionView[],
  scoresOf: (executionId: string) => ScoreView[],
  meta: SessionMeta = { instance: "local", epoch: "0" },
): LogRecord[] {
  const producers = round(producerOf(selection.phase))
    .filter((execution) => execution.state === "accepted" && execution.result_status === "succeeded")
    .sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
  const reviews = new Map(
    round(reviewerOf(selection.phase))
      .filter((execution) => execution.state === "accepted")
      .map((execution) => [execution.slot, execution]),
  );
  const out: LogRecord[] = [];
  for (const producer of producers) {
    const review = reviews.get(producer.slot);
    for (const score of review ? scoresOf(review.execution_id) : []) {
      out.push(record(selection, producer, score.category, score.score, meta, score.evidence));
    }
    const total = selection.totals[producer.slot];
    if (total !== undefined) out.push(record(selection, producer, "total", total, meta));
    const eligible = selection.eligible[producer.slot] ? 1 : 0;
    out.push(record(selection, producer, "eligible", eligible, meta, selection.reasons[producer.slot] ?? ""));
    const winner = selection.winner_slot === producer.slot ? 1 : 0;
    out.push(record(selection, producer, "winner", winner, meta, selection.tiebreak ?? ""));
  }
  return out;
}
