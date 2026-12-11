/** `/improve` requests: durable, one at a time per repository, and answered where they were asked. */

import { IMPROVE_COLUMNS } from "./columns.ts";
import type { StoreDb } from "./context.ts";
import { date, jsonText, seconds } from "./db.ts";

export type ImproveSource = "comment" | "cli" | "console" | "schedule";
export type ImproveState = "queued" | "running" | "done" | "failed";

export type ImproveRun = {
  id: number;
  repo: string;
  requested_by: string;
  source: ImproveSource;
  source_ref: string;
  focus: string | null;
  state: ImproveState;
  base_sha: string | null;
  execution_id: string | null;
  outcome: string | null;
  reason: string | null;
  card_id: string | null;
  inputs: string;
  restarts: number;
  created_at: number;
  updated_at: number;
};

export type NewImproveRun = {
  repo: string;
  requested_by: string;
  source: ImproveSource;
  source_ref: string;
  focus: string | null;
};

const read = (row: Record<string, unknown>): ImproveRun => ({
  id: Number(row.id),
  repo: String(row.repo),
  requested_by: String(row.requested_by),
  source: String(row.source) as ImproveSource,
  source_ref: String(row.source_ref),
  focus: row.focus == null ? null : String(row.focus),
  state: String(row.state) as ImproveState,
  base_sha: row.base_sha == null ? null : String(row.base_sha),
  execution_id: row.execution_id == null ? null : String(row.execution_id),
  outcome: row.outcome == null ? null : String(row.outcome),
  reason: row.reason == null ? null : String(row.reason),
  card_id: row.card_id == null ? null : String(row.card_id),
  inputs: jsonText(row.inputs) || "[]",
  restarts: Number(row.restarts),
  created_at: seconds(row.created_at),
  updated_at: seconds(row.updated_at),
});

export async function improveRunOf(db: StoreDb, id: number): Promise<ImproveRun | null> {
  const row = await db.q.get<Record<string, unknown>>(`SELECT ${IMPROVE_COLUMNS} FROM improve_runs WHERE id = ?`, id);
  return row ? read(row) : null;
}

export async function improveRunByRef(db: StoreDb, ref: string): Promise<ImproveRun | null> {
  const row = await db.q.get<Record<string, unknown>>(
    `SELECT ${IMPROVE_COLUMNS} FROM improve_runs WHERE source_ref = ?`,
    ref,
  );
  return row ? read(row) : null;
}

export async function improveRunsOf(db: StoreDb, repo: string): Promise<ImproveRun[]> {
  return (
    await db.q.all<Record<string, unknown>>(
      `SELECT ${IMPROVE_COLUMNS} FROM improve_runs WHERE repo = ? ORDER BY created_at, id`,
      repo,
    )
  ).map(read);
}

export async function queuedImproveRuns(db: StoreDb): Promise<ImproveRun[]> {
  return (
    await db.q.all<Record<string, unknown>>(
      `SELECT ${IMPROVE_COLUMNS} FROM improve_runs WHERE state = 'queued' ORDER BY created_at, id`,
    )
  ).map(read);
}

export async function runningImproveRuns(db: StoreDb): Promise<ImproveRun[]> {
  return (
    await db.q.all<Record<string, unknown>>(
      `SELECT ${IMPROVE_COLUMNS} FROM improve_runs WHERE state = 'running' ORDER BY created_at, id`,
    )
  ).map(read);
}

/** The newest request of a repository: what the weekly schedule measures from. */
export async function latestImproveOf(db: StoreDb, repo: string): Promise<ImproveRun | null> {
  const row = await db.q.get<Record<string, unknown>>(
    `SELECT ${IMPROVE_COLUMNS} FROM improve_runs WHERE repo = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    repo,
  );
  return row ? read(row) : null;
}

/** Null when the same request was already recorded. */
export async function saveImproveRun(db: StoreDb, req: NewImproveRun): Promise<ImproveRun | null> {
  if (await improveRunByRef(db, req.source_ref)) return null;
  const now = date(db.now());
  const row = await db.q.get<{ id: number }>(
    `INSERT INTO improve_runs(repo, requested_by, source, source_ref, focus, state, created_at, updated_at)
     VALUES (?,?,?,?,?,'queued',?,?) RETURNING id`,
    req.repo,
    req.requested_by,
    req.source,
    req.source_ref,
    req.focus,
    now,
    now,
  );
  return improveRunOf(db, Number(row?.id));
}

/** A sign of life: the run is still being worked on, so `recover` must not take it for an interrupted one. */
export async function touchImproveRun(db: StoreDb, id: number): Promise<void> {
  await db.q.run("UPDATE improve_runs SET updated_at = ? WHERE id = ? AND state = 'running'", date(db.now()), id);
}

const COLUMNS = ["state", "base_sha", "inputs", "execution_id", "outcome", "reason", "card_id", "restarts"] as const;

export async function setImproveRun(
  db: StoreDb,
  id: number,
  fields: Partial<Pick<ImproveRun, (typeof COLUMNS)[number]>>,
): Promise<ImproveRun> {
  const keys = COLUMNS.filter((key) => fields[key] !== undefined);
  if (keys.length > 0) {
    const values = keys.map((key) => fields[key] as string | number | null);
    await db.q.run(
      `UPDATE improve_runs SET ${keys.map((key) => `${key} = ?`).join(", ")}, updated_at = ? WHERE id = ?`,
      ...values,
      date(db.now()),
      id,
    );
  }
  const row = await improveRunOf(db, id);
  if (!row) throw new Error(`missing improve run ${id}`);
  return row;
}
