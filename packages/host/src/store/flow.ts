/** Reservations, transitions, receipts and the telemetry marks. One transaction each. */

import { randomBytes } from "node:crypto";
import type { Cursor } from "@omnipatrol/kernel";
import { type InputRef, PHASES, type Phase, phaseOf, producerOf, reviewerOf, type Stage } from "@omnipatrol/kernel";
import { EXECUTION_COLUMNS, RECEIPT_COLUMNS, TURN_EVENT_COLUMNS } from "./columns.ts";
import type { StoreDb } from "./context.ts";
import { date, jsonText, nullableSeconds, seconds } from "./db.ts";
import {
  AlreadyActive,
  type Artifact,
  AtCapacity,
  type Card,
  DuplicateDispatch,
  dumpRefs,
  type ExecField,
  type Execution,
  executionFrom,
  type FieldValue,
  IllegalTransition,
  type OutboxOp,
  parseRefs,
  type Receipt,
  type Score,
  StaleGeneration,
  StoreError,
  type TurnEvent,
} from "./rows.ts";

const ORDER = ["intent", "creating", "provisioning", "running", "collecting"] as const;
const TERMINAL = new Set(["accepted", "failed", "cancelled"]);

type ReserveInput = {
  cardId: string;
  cursor: Cursor;
  slot: string;
  infraRetry: number;
  harness: string;
  model: string;
  effort: string | null;
  profileHash: string;
  profile?: string | null;
  configHash: string;
  inputs: readonly InputRef[];
  timeoutS: number;
  maxActive: number;
  expectedHead?: string | null;
  rubricSha256?: string | null;
};

export async function reserve(db: StoreDb, input: ReserveInput): Promise<Execution> {
  let id = "";
  await db.tx(async () => {
    const item = await db.getCard(input.cardId);
    if (!item) throw new StoreError(`unknown card ${input.cardId}`);
    if ((await db.activeFor(input.cardId)).some((row) => row.slot === input.slot)) {
      throw new AlreadyActive(`${input.cardId} slot ${input.slot}`);
    }
    if ((await db.active()).length >= input.maxActive) throw new AtCapacity(String(input.maxActive));
    const key = `${input.cardId}:${item.generation}:${input.cursor.stage}:${input.cursor.attempt}:${input.slot}:${input.infraRetry}`;
    if (await db.q.get("SELECT 1 AS ok FROM executions WHERE dispatch_key = ?", key)) throw new DuplicateDispatch(key);
    id = `e-${randomBytes(6).toString("hex")}`;
    const now = db.now();
    await db.q.run(
      `INSERT INTO executions(id,card_id,generation,stage,attempt,slot,infra_retry,dispatch_key,state,harness,model,
       effort,profile_hash,rubric_sha256,config_hash,inputs,expected_head,deadline_at,created_at,profile)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::text::jsonb,?,?,?,?)`,
      id,
      input.cardId,
      item.generation,
      input.cursor.stage,
      input.cursor.attempt,
      input.slot,
      input.infraRetry,
      key,
      "intent",
      input.harness,
      input.model,
      input.effort,
      input.profileHash,
      input.rubricSha256 ?? null,
      input.configHash,
      dumpRefs(input.inputs),
      input.expectedHead ?? null,
      date(now + input.timeoutS),
      date(now),
      input.profile ?? null,
    );
  });
  return db.getExecution(id);
}

export async function advance(
  db: StoreDb,
  executionId: string,
  to: Execution["state"],
  fields: Partial<Record<ExecField, FieldValue>>,
): Promise<void> {
  await db.tx(async () => {
    const current = await db.getExecution(executionId);
    const from = ORDER.indexOf(current.state as (typeof ORDER)[number]);
    const dest = ORDER.indexOf(to as (typeof ORDER)[number]);
    if (from < 0 || dest < 0 || (dest - from !== 0 && dest - from !== 1)) {
      throw new IllegalTransition(`${current.state} -> ${to}`);
    }
    await db.q.run("UPDATE executions SET state = ? WHERE id = ?", to, executionId);
    await db.setFields(executionId, fields);
  });
}

export async function accept(
  db: StoreDb,
  executionId: string,
  receipt: Receipt,
  artifacts: readonly Artifact[],
  scores: readonly Score[],
  outbox: readonly OutboxOp[],
  item: Card | null,
  fields: Partial<Record<ExecField, FieldValue>>,
): Promise<void> {
  await db.tx(async () => {
    const current = await db.getExecution(executionId);
    const work = await db.getCard(current.card_id);
    if (!work || work.generation !== current.generation) throw new StaleGeneration(executionId);
    if (current.state !== "collecting") throw new IllegalTransition(`${current.state} -> accepted`);
    for (const artifact of artifacts) await db.putArtifact(artifact);
    const now = db.now();
    await db.q.run(
      `INSERT INTO receipts(id,execution_id,card_id,stage,generation,receipt_status,inputs,artifact_refs,head_sha,result_json,created_at)
       VALUES (?,?,?,?,?,?,?::text::jsonb,?::text::jsonb,?,?,?)`,
      receipt.receipt_id,
      receipt.execution_id,
      receipt.card_id,
      receipt.stage,
      receipt.generation,
      receipt.status,
      dumpRefs(receipt.inputs),
      dumpRefs(receipt.artifact_refs),
      receipt.head_sha,
      receipt.result_json,
      date(now),
    );
    for (const score of scores) {
      await db.q.run(
        "INSERT INTO scores(execution_id, category, score, evidence) VALUES (?,?,?,?)",
        executionId,
        score.category,
        score.score,
        score.evidence,
      );
    }
    for (const op of outbox) await db.insertOutbox(op);
    await db.q.run(
      "UPDATE executions SET state = ?, result_status = ?, finished_at = ? WHERE id = ?",
      "accepted",
      receipt.status,
      date(now),
      executionId,
    );
    await db.setFields(executionId, fields);
    if (item) await db.putCard(item);
  });
}

export async function finish(
  db: StoreDb,
  executionId: string,
  to: "failed" | "cancelled" | "uncertain",
  reason: string,
  outbox: readonly OutboxOp[] = [],
  item: Card | null = null,
): Promise<void> {
  await db.tx(async () => {
    const current = await db.getExecution(executionId);
    if (TERMINAL.has(current.state)) throw new IllegalTransition(`${current.state} -> ${to}`);
    await db.q.run(
      "UPDATE executions SET state = ?, reason = ?, finished_at = ? WHERE id = ?",
      to,
      reason,
      to === "uncertain" ? null : date(db.now()),
      executionId,
    );
    for (const op of outbox) await db.insertOutbox(op);
    if (item) await db.putCard(item);
  });
}

export async function newGeneration(
  db: StoreDb,
  cardId: string,
  cursor: Cursor,
  invalidateFrom: Phase,
  reason: string,
): Promise<number> {
  return db.tx(async () => {
    const item = await db.getCard(cardId);
    if (!item) throw new StoreError(`unknown card ${cardId}`);
    const first = PHASES.indexOf(invalidateFrom);
    const now = db.now();
    const receipts = await db.q.all<{ receipt_id: string; stage: Stage }>(
      "SELECT id AS receipt_id, stage FROM receipts WHERE card_id = ? AND invalidated_at IS NULL",
      cardId,
    );
    for (const row of receipts) {
      if (PHASES.indexOf(phaseOf(row.stage)) >= first) {
        await db.q.run(
          "UPDATE receipts SET invalidated_at = ?, invalidated_reason = ? WHERE id = ?",
          date(now),
          reason,
          row.receipt_id,
        );
      }
    }
    const selections = await db.q.all<{ selection_id: string; phase: Phase }>(
      "SELECT id AS selection_id, phase FROM selections WHERE card_id = ? AND invalidated_at IS NULL",
      cardId,
    );
    for (const row of selections) {
      if (PHASES.indexOf(row.phase) >= first) {
        await db.q.run(
          "UPDATE selections SET invalidated_at = ?, invalidated_reason = ? WHERE id = ?",
          date(now),
          reason,
          row.selection_id,
        );
      }
    }
    await db.putCard({ ...item, generation: item.generation + 1, cursor, allow_protected: [] });
    return item.generation + 1;
  });
}

export async function appendEvents(
  db: StoreDb,
  executionId: string,
  startOffset: number,
  rows: readonly [number, string, Record<string, unknown>][],
): Promise<number> {
  return db.tx(async () => {
    const current = await db.getExecution(executionId);
    if (current.events_offset !== startOffset || rows.length === 0) return current.events_offset;
    let seq = Number(
      (
        await db.q.get<{ seq: number }>(
          "SELECT COALESCE(MAX(seq), 0) AS seq FROM turn_events WHERE execution_id = ?",
          executionId,
        )
      )?.seq ?? 0,
    );
    const now = db.now();
    for (const [offset, kind, payload] of rows) {
      if (kind === "delta") continue;
      seq += 1;
      await db.q.run(
        "INSERT INTO turn_events(execution_id,seq,event_offset,received_at,event_kind,payload) VALUES (?,?,?,?,?,?::text::jsonb)",
        executionId,
        seq,
        offset,
        date(now),
        kind,
        JSON.stringify(payload),
      );
    }
    const end = rows[rows.length - 1]?.[0] ?? current.events_offset;
    await db.q.run("UPDATE executions SET events_offset = ? WHERE id = ?", end, executionId);
    return end;
  });
}

export async function turnEvents(db: StoreDb, executionId: string): Promise<TurnEvent[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${TURN_EVENT_COLUMNS} FROM turn_events WHERE execution_id = ? ORDER BY seq`,
    executionId,
  );
  return rows.map((row) => ({
    execution_id: String(row.execution_id),
    seq: Number(row.seq),
    offset: Number(row.offset),
    received_at: seconds(row.received_at),
    kind: String(row.kind),
    payload: JSON.parse(jsonText(row.payload)) as Record<string, unknown>,
  }));
}

export async function listExecutions(db: StoreDb, cardId?: string): Promise<Execution[]> {
  const rows = cardId
    ? await db.q.all<Record<string, unknown>>(
        `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE card_id = ? ORDER BY seq`,
        cardId,
      )
    : await db.q.all<Record<string, unknown>>(`SELECT ${EXECUTION_COLUMNS} FROM executions ORDER BY seq`);
  return rows.map(executionFrom);
}

export async function roundOf(
  db: StoreDb,
  cardId: string,
  generation: number,
  stage: Stage,
  attempt: number,
): Promise<Execution[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE card_id = ? AND generation = ? AND stage = ? AND attempt = ? ORDER BY seq`,
    cardId,
    generation,
    stage,
    attempt,
  );
  return rows.map(executionFrom);
}

export async function phaseExecutions(
  db: StoreDb,
  cardId: string,
  generation: number,
  phase: Phase,
): Promise<Execution[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE card_id = ? AND generation = ? AND stage IN (?, ?) ORDER BY seq`,
    cardId,
    generation,
    producerOf(phase),
    reviewerOf(phase),
  );
  return rows.map(executionFrom);
}

export async function unexportedExecutions(db: StoreDb, limit = 50): Promise<Execution[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE exported_at IS NULL AND state IN ('accepted','failed','cancelled')
     AND NOT (candidate_sha IS NOT NULL AND COALESCE(checks_state, 'pending') = 'pending')
     ORDER BY seq LIMIT ?`,
    limit,
  );
  return rows.map(executionFrom);
}

export async function unmeasuredExecutions(db: StoreDb, limit = 50): Promise<Execution[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE metrics_exported_at IS NULL AND state IN ('accepted','failed','cancelled')
     AND NOT (candidate_sha IS NOT NULL AND COALESCE(checks_state, 'pending') = 'pending')
     ORDER BY seq LIMIT ?`,
    limit,
  );
  return rows.map(executionFrom);
}

export async function markMetricsExported(
  db: StoreDb,
  executionIds: readonly string[],
  selectionIds: readonly string[],
): Promise<void> {
  await db.tx(async () => {
    const now = date(db.now());
    for (const id of executionIds)
      await db.q.run("UPDATE executions SET metrics_exported_at = ? WHERE id = ?", now, id);
    for (const id of selectionIds)
      await db.q.run("UPDATE selections SET metrics_exported_at = ? WHERE id = ?", now, id);
  });
}

export async function markExported(
  db: StoreDb,
  executionIds: readonly string[],
  selectionIds: readonly string[],
): Promise<void> {
  await db.tx(async () => {
    const now = date(db.now());
    for (const id of executionIds) {
      await db.q.run("UPDATE executions SET exported_at = ? WHERE id = ?", now, id);
      await db.q.run("UPDATE turn_events SET exported = true WHERE execution_id = ?", id);
    }
    for (const id of selectionIds) await db.q.run("UPDATE selections SET exported_at = ? WHERE id = ?", now, id);
  });
}

export async function markScoresExported(db: StoreDb, selectionIds: readonly string[]): Promise<void> {
  await db.tx(async () => {
    const now = date(db.now());
    for (const id of selectionIds) await db.q.run("UPDATE selections SET scores_exported_at = ? WHERE id = ?", now, id);
  });
}

export async function resetExport(db: StoreDb, cardId: string): Promise<number> {
  return db.tx(async () => {
    const changed = await db.q.run(
      "UPDATE executions SET exported_at = NULL, metrics_exported_at = NULL WHERE card_id = ? RETURNING 1",
      cardId,
    );
    await db.q.run(
      "UPDATE turn_events SET exported = false WHERE execution_id IN (SELECT id FROM executions WHERE card_id = ?)",
      cardId,
    );
    await db.q.run(
      "UPDATE selections SET exported_at = NULL, scores_exported_at = NULL, metrics_exported_at = NULL WHERE card_id = ?",
      cardId,
    );
    return changed;
  });
}

export async function receiptOf(db: StoreDb, executionId: string): Promise<Receipt | null> {
  const row = await db.q.get<Record<string, unknown>>(
    `SELECT ${RECEIPT_COLUMNS} FROM receipts WHERE execution_id = ?`,
    executionId,
  );
  if (!row) return null;
  return {
    receipt_id: String(row.receipt_id),
    execution_id: String(row.execution_id),
    card_id: String(row.card_id),
    stage: String(row.stage) as Stage,
    generation: Number(row.generation),
    status: String(row.status),
    inputs: parseRefs(jsonText(row.inputs)),
    artifact_refs: parseRefs(jsonText(row.artifact_refs)),
    head_sha: row.head_sha == null ? null : String(row.head_sha),
    result_json: String(row.result_json),
    created_at: seconds(row.created_at),
    invalidated_at: nullableSeconds(row.invalidated_at),
  };
}

export async function scoresOf(db: StoreDb, executionId: string): Promise<Score[]> {
  const rows = await db.q.all<{ category: string; score: number; evidence: string }>(
    "SELECT category, score, evidence FROM scores WHERE execution_id = ? ORDER BY category",
    executionId,
  );
  return rows.map((row) => ({ category: row.category, score: Number(row.score), evidence: row.evidence }));
}
