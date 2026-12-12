/** Selections, the outbox, quotas, problems and pull-request checks. */

import type { Phase } from "@omnipatrol/kernel";
import { SELECTION_COLUMNS } from "./columns.ts";
import type { StoreDb } from "./context.ts";
import { date, jsonText, nullableSeconds, seconds } from "./db.ts";
import {
  type Card,
  type OutboxOp,
  type ProblemRow,
  type QuotaRow,
  type SelectionRow,
  StaleGeneration,
} from "./rows.ts";

export async function recordSelection(
  db: StoreDb,
  row: SelectionRow,
  outbox: readonly OutboxOp[],
  item: Card,
): Promise<void> {
  await db.tx(async () => {
    const current = await db.getCard(row.card_id);
    if (!current || current.generation !== row.generation) throw new StaleGeneration(row.selection_id);
    await db.q.run(
      `INSERT INTO selections(id,card_id,generation,phase,attempt,winner_slot,winner_execution,rubric_sha256,
       totals,eligible,reasons,tiebreak,feedback,created_at) VALUES (?,?,?,?,?,?,?,?,?::text::jsonb,?::text::jsonb,?::text::jsonb,?,?::text::jsonb,?)`,
      row.selection_id,
      row.card_id,
      row.generation,
      row.phase,
      row.attempt,
      row.winner_slot,
      row.winner_execution_id,
      row.rubric_sha256,
      JSON.stringify(row.totals),
      JSON.stringify(row.eligible),
      JSON.stringify(row.reasons),
      row.tiebreak,
      JSON.stringify(row.feedback),
      date(db.now()),
    );
    for (const op of outbox) await db.insertOutbox(op);
    await db.putCard(item);
  });
}

export async function selection(
  db: StoreDb,
  cardId: string,
  generation: number,
  phase: Phase,
  attempt: number,
): Promise<SelectionRow | null> {
  const row = await db.q.get<Record<string, unknown>>(
    `SELECT ${SELECTION_COLUMNS} FROM selections WHERE card_id = ? AND generation = ? AND phase = ? AND attempt = ?`,
    cardId,
    generation,
    phase,
    attempt,
  );
  return row ? selectionFrom(row) : null;
}

export async function phaseSelections(
  db: StoreDb,
  cardId: string,
  generation: number,
  phase: Phase,
): Promise<SelectionRow[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${SELECTION_COLUMNS} FROM selections WHERE card_id = ? AND generation = ? AND phase = ? ORDER BY created_at, seq`,
    cardId,
    generation,
    phase,
  );
  return rows.map(selectionFrom);
}

export async function winner(db: StoreDb, cardId: string, phase: Phase): Promise<SelectionRow | null> {
  const row = await db.q.get<Record<string, unknown>>(
    `SELECT ${SELECTION_COLUMNS} FROM selections WHERE card_id = ? AND phase = ? AND invalidated_at IS NULL AND winner_slot IS NOT NULL
     ORDER BY created_at DESC, seq DESC LIMIT 1`,
    cardId,
    phase,
  );
  return row ? selectionFrom(row) : null;
}

export async function selections(db: StoreDb, since = 0): Promise<SelectionRow[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${SELECTION_COLUMNS} FROM selections WHERE created_at >= ? ORDER BY created_at`,
    date(since),
  );
  return rows.map(selectionFrom);
}

export async function unexportedSelections(db: StoreDb, limit = 50): Promise<SelectionRow[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${SELECTION_COLUMNS} FROM selections WHERE exported_at IS NULL ORDER BY created_at LIMIT ?`,
    limit,
  );
  return rows.map(selectionFrom);
}

export async function unscoredSelections(db: StoreDb, limit = 50): Promise<SelectionRow[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${SELECTION_COLUMNS} FROM selections WHERE exported_at IS NOT NULL AND scores_exported_at IS NULL ORDER BY created_at LIMIT ?`,
    limit,
  );
  return rows.map(selectionFrom);
}

export async function unmeasuredSelections(db: StoreDb, limit = 50): Promise<SelectionRow[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${SELECTION_COLUMNS} FROM selections WHERE metrics_exported_at IS NULL ORDER BY created_at LIMIT ?`,
    limit,
  );
  return rows.map(selectionFrom);
}

export async function enqueue(db: StoreDb, ops: readonly OutboxOp[], item: Card | null = null): Promise<void> {
  await db.tx(async () => {
    for (const op of ops) await db.insertOutbox(op);
    if (item) await db.putCard(item);
  });
}

export async function enqueueBuildRoundComment(db: StoreDb, op: OutboxOp): Promise<void> {
  await db.tx(async () => {
    const marker = String(op.payload.marker);
    const roundComments = "card_id = ? AND type = 'comment' AND payload->>'marker' = ?";
    const latest = await db.q.get<{ seq: number; body: string }>(
      `SELECT id AS seq, payload->>'body' AS body FROM outboxes WHERE ${roundComments} ORDER BY id DESC LIMIT 1`,
      op.card_id,
      marker,
    );
    const keep = latest && latest.body === op.payload.body ? latest.seq : 0;
    await db.q.run(
      `DELETE FROM outboxes WHERE ${roundComments} AND state = 'pending' AND id <> ?`,
      op.card_id,
      marker,
      keep,
    );
    if (!keep) await db.insertOutbox(op);
  });
}

export async function dueOutbox(db: StoreDb): Promise<OutboxOp[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    "SELECT * FROM outboxes WHERE state = 'pending' AND retry_at <= ? ORDER BY id",
    date(db.now()),
  );
  return rows.map(outboxFrom);
}

export async function hasPending(db: StoreDb, cardId: string, kind: string): Promise<boolean> {
  return (
    (await db.q.get(
      "SELECT 1 AS ok FROM outboxes WHERE card_id = ? AND type = ? AND state = 'pending'",
      cardId,
      kind,
    )) != null
  );
}

export async function outboxDone(db: StoreDb, key: string, remoteRef: string): Promise<void> {
  await db.tx(async () => {
    await db.q.run("UPDATE outboxes SET state = 'done', remote_ref = ? WHERE operation_key = ?", remoteRef, key);
  });
}

export async function outboxFailed(db: StoreDb, key: string, error: string, retryAt: number): Promise<void> {
  await db.tx(async () => {
    await db.q.run(
      "UPDATE outboxes SET last_error = ?, retry_at = ? WHERE operation_key = ?",
      error,
      date(retryAt),
      key,
    );
  });
}

export async function markEvent(
  db: StoreDb,
  source: string,
  eventId: string,
  cardId: string,
  kind: string,
  outcome: string,
): Promise<boolean> {
  return db.tx(async () => {
    const changed = await db.q.run(
      `INSERT INTO events(source, source_event, card_id, event_type, processed_at, outcome)
       VALUES (?,?,?,?,?,?) ON CONFLICT (source, source_event) DO NOTHING RETURNING 1`,
      source,
      eventId,
      cardId === "" ? null : cardId,
      kind,
      date(db.now()),
      outcome,
    );
    return changed === 1;
  });
}

export async function seenEvent(db: StoreDb, source: string, eventId: string): Promise<boolean> {
  return (await db.q.get("SELECT 1 AS ok FROM events WHERE source = ? AND source_event = ?", source, eventId)) != null;
}

export async function setQuota(db: StoreDb, harness: string, until: number, reason: string): Promise<void> {
  await db.tx(async () => {
    await db.q.run(
      `INSERT INTO quotas(harness, expires_at, reason, seen_at) VALUES (?,?,?,?)
       ON CONFLICT (harness) DO UPDATE SET expires_at = excluded.expires_at, reason = excluded.reason,
       seen_at = excluded.seen_at`,
      harness,
      date(until),
      reason,
      date(db.now()),
    );
  });
}

export async function activeQuotas(db: StoreDb): Promise<Record<string, QuotaRow>> {
  const rows = await db.q.all<{ harness: string; until: Date; reason: string; seen_at: Date }>(
    "SELECT harness, expires_at AS until, reason, seen_at FROM quotas WHERE expires_at > ?",
    date(db.now()),
  );
  return Object.fromEntries(
    rows.map((row) => [
      row.harness,
      { harness: row.harness, until: seconds(row.until), reason: row.reason, seen_at: seconds(row.seen_at) },
    ]),
  );
}

export async function addProblem(
  db: StoreDb,
  cardId: string,
  executionId: string | null,
  kind: string,
  signature: string,
  summary: string,
): Promise<void> {
  await db.tx(async () => {
    await db.q.run(
      "INSERT INTO problems(card_id, execution_id, problem_kind, signature, summary, happened_at) VALUES (?,?,?,?,?,?)",
      cardId,
      executionId,
      kind,
      signature,
      summary,
      date(db.now()),
    );
  });
}

export async function problems(db: StoreDb, since = 0, cardId?: string): Promise<ProblemRow[]> {
  const rows = cardId
    ? await db.q.all<Record<string, unknown>>(
        "SELECT * FROM problems WHERE happened_at >= ? AND card_id = ? ORDER BY id",
        date(since),
        cardId,
      )
    : await db.q.all<Record<string, unknown>>("SELECT * FROM problems WHERE happened_at >= ? ORDER BY id", date(since));
  return rows.map((row) => ({
    card_id: String(row.card_id),
    execution_id: row.execution_id == null ? null : String(row.execution_id),
    kind: String(row.problem_kind),
    signature: String(row.signature),
    summary: String(row.summary),
    at: seconds(row.happened_at),
  }));
}

export async function recordPrCheck(db: StoreDb, cardId: string, sha: string, state: string): Promise<void> {
  await db.tx(async () => {
    await db.q.run(
      "INSERT INTO pr_checks(card_id, sha, state, happened_at) VALUES (?,?,?,?) ON CONFLICT (card_id, sha) DO NOTHING",
      cardId,
      sha,
      state,
      date(db.now()),
    );
  });
}

export async function prChecks(db: StoreDb, cardId: string): Promise<[string, string, number][]> {
  const rows = await db.q.all<{ sha: string; state: string; at: Date }>(
    "SELECT sha, state, happened_at AS at FROM pr_checks WHERE card_id = ? ORDER BY happened_at",
    cardId,
  );
  return rows.map((row) => [row.sha, row.state, seconds(row.at)]);
}

export function selectionFrom(row: Record<string, unknown>): SelectionRow {
  return {
    selection_id: String(row.selection_id),
    card_id: String(row.card_id),
    generation: Number(row.generation),
    phase: String(row.phase) as Phase,
    attempt: Number(row.attempt),
    winner_slot: row.winner_slot == null ? null : String(row.winner_slot),
    winner_execution_id: row.winner_execution_id == null ? null : String(row.winner_execution_id),
    rubric_sha256: String(row.rubric_sha256),
    totals: JSON.parse(jsonText(row.totals)) as Record<string, number>,
    eligible: JSON.parse(jsonText(row.eligible)) as Record<string, boolean>,
    reasons: JSON.parse(jsonText(row.reasons)) as Record<string, string>,
    tiebreak: row.tiebreak == null ? null : String(row.tiebreak),
    feedback: JSON.parse(jsonText(row.feedback)) as Record<string, string[]>,
    created_at: seconds(row.created_at),
    invalidated_at: nullableSeconds(row.invalidated_at),
    exported_at: nullableSeconds(row.exported_at),
    scores_exported_at: nullableSeconds(row.scores_exported_at),
  };
}

function outboxFrom(row: Record<string, unknown>): OutboxOp {
  return {
    operation_key: String(row.operation_key),
    card_id: String(row.card_id),
    type: String(row.type),
    payload: JSON.parse(jsonText(row.payload)) as Record<string, unknown>,
  };
}
