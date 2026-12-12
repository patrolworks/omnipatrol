import type { Cursor, InputRef, Phase, Stage } from "@omnipatrol/kernel";
import * as board from "./board.ts";
import { type BuildQuotaBatch, buildQuotaClosures, closeBuildQuotaSlots } from "./build-quota.ts";
import { ARTIFACT_COLUMNS, CARD_COLUMNS, EXECUTION_COLUMNS } from "./columns.ts";
import type { StoreDb } from "./context.ts";
import { Db, date, numbered, seconds } from "./db.ts";
import { FIELD_COLUMN, INSTANTS, JSON_FIELDS } from "./fields.ts";
import * as flow from "./flow.ts";
import { acquireStoreLock } from "./lock.ts";
import { artifactFrom, requestFrom } from "./mappers.ts";
import { ensureMeta, type Meta, readMeta } from "./meta.ts";
import { applyMigrations } from "./migrate.ts";
import { issueRow } from "./native-issues.ts";
import { openReadonly } from "./readonly.ts";
import { openRequests, type RequestWriter } from "./request-writer.ts";
import {
  type Artifact,
  type BoardRequest,
  type Card,
  EXEC_FIELDS,
  type ExecField,
  type Execution,
  executionFrom,
  type FieldValue,
  KeyError,
  newCard,
  type OutboxOp,
  type ProblemRow,
  type QuotaRow,
  type Receipt,
  type Score,
  type SelectionRow,
  type TurnEvent,
  workFrom,
} from "./rows.ts";
import { CARD_UPSERT } from "./sql.ts";

/** What the mirror showed when a move was last tried, and where it was being moved. */
export type Seen = { column: string; revision: string; target: string };
type ColumnChange = { expected: string; target: string; earlier?: string[]; seen?: Seen };

export type Placed<T> = T & { repo: string; issue_number: number };

export class Store implements StoreDb {
  readonly db: Db;
  private readonly clock: () => number;
  private readonly owner: string;

  constructor(db: Db, clock: () => number = () => Math.floor(Date.now() / 1000), owner = "store") {
    this.db = db;
    this.clock = clock;
    this.owner = owner;
  }

  get q() {
    return this.db.q;
  }

  static openRequests(url: string, clock?: () => number): RequestWriter {
    return openRequests(url, clock);
  }

  static openReadonly(url: string, clock?: () => number): Promise<Store> {
    return openReadonly(url, clock);
  }

  now(): number {
    return this.clock();
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  /** Applies the migrations this release carries; the number it returns is how many were missing. */
  async migrate(instance = "test"): Promise<number> {
    const applied = await applyMigrations(this.db.sql);
    await ensureMeta(this.q, instance, this.now());
    return applied;
  }

  async meta(): Promise<Meta> {
    return readMeta(this.q);
  }

  async isMigrated(): Promise<boolean> {
    return (await this.q.get("SELECT 1 AS ok FROM schema_migrations LIMIT 1")) != null;
  }

  async tx<T>(body: () => Promise<T>, isolation: "read committed" | "repeatable read" = "read committed"): Promise<T> {
    return this.db.tx(body, isolation);
  }

  /** Hold the store lock until the returned function runs. The CLI needs this across an async tick. */
  acquire(_owner = this.owner): Promise<() => Promise<void>> {
    return acquireStoreLock(this.db.sql);
  }

  async withLock<T>(body: () => Promise<T>): Promise<T> {
    const unlock = await this.acquire();
    try {
      return await body();
    } finally {
      await unlock();
    }
  }

  async upsertCard(item: Card): Promise<void> {
    await this.tx(async () => this.putCard(item));
  }

  async putCard(item: Card): Promise<void> {
    await this.q.run(
      CARD_UPSERT,
      item.card_id,
      item.repo,
      item.issue_number,
      item.issue_source,
      item.delivery_kind,
      item.workflow,
      item.title,
      item.body,
      item.mirror_item_id,
      date(item.comments_from),
      item.accepted_stage,
      item.generation,
      item.issue_snapshot_hash,
      item.issue_artifact_id,
      item.base_sha,
      item.candidate_sha,
      item.pr_number,
      item.state,
      date(item.state_since),
      item.reason,
      item.cursor.stage,
      item.cursor.attempt,
      JSON.stringify(item.feedback),
      JSON.stringify(item.allow_protected),
      JSON.stringify(item.scope),
      date(this.now()),
      date(item.fix_since),
    );
  }

  /** Each row with the repository and issue of its card, which is what telemetry is filed under. */
  private async placed<T extends { card_id: string }>(rows: T[]): Promise<Placed<T>[]> {
    const placed: Placed<T>[] = [];
    for (const row of rows) {
      const card = await this.q.get<{ repo: string; issue_number: number }>(
        "SELECT repo, issue_number FROM cards WHERE id = ?",
        row.card_id,
      );
      placed.push({ ...row, repo: card?.repo ?? "", issue_number: card?.issue_number ?? 0 });
    }
    return placed;
  }

  /** The next key number: `P-1`, `P-2`, ... Never given twice. */
  async newCardNumber(): Promise<number> {
    const row = await this.q.get<{ number: number }>("SELECT nextval('card_numbers_seq') AS number");
    return Number(row?.number ?? 1);
  }

  async newCardId(): Promise<string> {
    return `P-${await this.newCardNumber()}`;
  }

  async cardByIssue(repo: string, issueNumber: number): Promise<Card | null> {
    const row = await issueRow(this, repo, issueNumber);
    return row ? workFrom({ ...(row as object) }) : null;
  }

  /** The card that opened a pull request, if any. Commands on the PR map back through this. */
  async cardByPr(repo: string, prNumber: number): Promise<Card | null> {
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
    const row = await this.q.get<Record<string, unknown>>(
      `SELECT ${CARD_COLUMNS} FROM cards WHERE repo = ? AND pr_number = ? ORDER BY state_since_at DESC LIMIT 1`,
      repo,
      prNumber,
    );
    return row ? workFrom(row) : null;
  }

  async commentMark(repo: string): Promise<number | null> {
    const row = await this.q.get<{ marked_at: Date }>("SELECT marked_at FROM comment_marks WHERE repo = ?", repo);
    return row == null ? null : seconds(row.marked_at);
  }

  async setCommentMark(repo: string, since: number): Promise<void> {
    await this.q.run(
      "INSERT INTO comment_marks(repo, marked_at) VALUES (?, ?) ON CONFLICT (repo) DO UPDATE SET marked_at = excluded.marked_at",
      repo,
      date(since),
    );
  }

  async addRequest(
    request: Pick<BoardRequest, "kind" | "repo" | "issue_number"> & { source?: BoardRequest["source"] },
    argument: string | null = null,
  ): Promise<number> {
    const row = await this.q.get<{ id: number }>(
      "INSERT INTO board_requests (kind, repo, issue_number, requested_at, argument, source) VALUES (?,?,?,?,?,?) RETURNING id",
      request.kind,
      request.repo,
      request.issue_number,
      date(this.now()),
      argument,
      request.source ?? "cli",
    );
    return Number(row?.id);
  }

  async pendingRequests(): Promise<BoardRequest[]> {
    const rows = await this.q.all<Record<string, unknown>>(
      "SELECT * FROM board_requests WHERE handled_at IS NULL ORDER BY id",
    );
    return rows.map(requestFrom);
  }

  async recentRequests(limit: number): Promise<BoardRequest[]> {
    const rows = await this.q.all<Record<string, unknown>>(
      "SELECT * FROM board_requests ORDER BY id DESC LIMIT ?",
      limit,
    );
    return rows.map(requestFrom);
  }

  async finishRequest(id: number, outcome: string): Promise<void> {
    await this.q.run(
      "UPDATE board_requests SET handled_at = ?, outcome = ? WHERE id = ?",
      date(this.now()),
      outcome,
      id,
    );
  }

  async getCard(cardId: string): Promise<Card | null> {
    const row = await this.q.get<Record<string, unknown>>(`SELECT ${CARD_COLUMNS} FROM cards WHERE id = ?`, cardId);
    return row ? workFrom(row) : null;
  }

  async cards(): Promise<Card[]> {
    const rows = await this.q.all<Record<string, unknown>>(`SELECT ${CARD_COLUMNS} FROM cards ORDER BY id`);
    return rows.map(workFrom);
  }

  async getExecution(executionId: string): Promise<Execution> {
    const row = await this.q.get<Record<string, unknown>>(
      `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE id = ?`,
      executionId,
    );
    if (!row) throw new KeyError(executionId);
    return executionFrom(row);
  }

  async active(): Promise<Execution[]> {
    const rows = await this.q.all<Record<string, unknown>>(
      `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE state NOT IN ('accepted','failed','cancelled') ORDER BY seq`,
    );
    return rows.map(executionFrom);
  }

  async activeFor(cardId: string): Promise<Execution[]> {
    return (await this.active()).filter((row) => row.card_id === cardId);
  }

  async setFields(executionId: string, fields: Partial<Record<ExecField, FieldValue>>): Promise<void> {
    const unknown = Object.keys(fields).filter((key) => !EXEC_FIELDS.includes(key as ExecField));
    if (unknown.length > 0) throw new Error(`unknown fields ${unknown.join(",")}`);
    for (const [key, value] of Object.entries(fields) as [ExecField, FieldValue][]) {
      const column = FIELD_COLUMN[key];
      const stored = INSTANTS.has(key) ? (value == null ? null : date(Number(value))) : value;
      const cast = JSON_FIELDS.has(key) ? "?::text::jsonb" : "?";
      await this.q.run(`UPDATE executions SET ${column} = ${cast} WHERE id = ?`, stored, executionId);
    }
  }

  async putArtifact(artifact: Artifact): Promise<void> {
    await this.q.run(
      `INSERT INTO artifacts(id, card_id, execution_id, artifact_kind, sha256, data, size) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT (id) DO NOTHING`,
      artifact.artifact_id,
      artifact.card_id,
      artifact.execution_id,
      artifact.kind,
      artifact.sha256,
      artifact.data,
      artifact.data.byteLength,
    );
  }

  /**
   * One column change waits for each card: a newer one replaces it and remembers where the mirror may still be, so an
   * old move is never applied after a new one.
   */
  private async supersedeColumn(op: OutboxOp): Promise<Record<string, unknown>> {
    const waiting = await this.q.all<{ payload: string }>(
      "SELECT payload FROM outboxes WHERE card_id = ? AND type = 'status' AND state = 'pending' ORDER BY id",
      op.card_id,
    );
    if (waiting.length === 0) return op.payload;
    await this.q.run("DELETE FROM outboxes WHERE card_id = ? AND type = 'status' AND state = 'pending'", op.card_id);
    const earlier = waiting.map((row) => JSON.parse(row.payload) as ColumnChange);
    const columns = earlier.flatMap((before) => [before.expected, ...(before.earlier ?? []), before.target]);
    const seen = earlier.flatMap((before) => (before.seen ? [before.seen] : [])).at(-1);
    return { ...op.payload, earlier: [...new Set(columns)], ...(seen ? { seen } : {}) };
  }

  /** Kept before the move: whatever the answer, it may have happened. */
  async markSeen(operationKey: string, seen: Seen): Promise<void> {
    await this.q.run(
      "UPDATE outboxes SET payload = jsonb_set(payload, '{seen}', ?::text::jsonb) WHERE operation_key = ?",
      JSON.stringify(seen),
      operationKey,
    );
  }

  async insertOutbox(op: OutboxOp): Promise<void> {
    const payload = op.type === "status" ? await this.supersedeColumn(op) : op.payload;
    await this.q.run(
      "INSERT INTO outboxes(operation_key,card_id,type,payload,state,retry_at) VALUES (?,?,?,?::text::jsonb,'pending',?) ON CONFLICT (operation_key) DO NOTHING",
      op.operation_key,
      op.card_id,
      op.type,
      JSON.stringify(payload),
      date(0),
    );
  }

  async reserve(
    cardId: string,
    cursor: Cursor,
    slot: string,
    infraRetry: number,
    input: {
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
    },
  ): Promise<Execution> {
    return flow.reserve(this, { cardId, cursor, slot, infraRetry, ...input });
  }

  async executions(cardId?: string): Promise<Execution[]> {
    return flow.listExecutions(this, cardId);
  }

  async round(cardId: string, generation: number, stage: Stage, attempt: number): Promise<Placed<Execution>[]> {
    return this.placed(await flow.roundOf(this, cardId, generation, stage, attempt));
  }

  async buildQuotaClosures(cardId: string, generation: number, attempt: number) {
    return buildQuotaClosures(this, cardId, generation, attempt);
  }

  async closeBuildQuotaSlots(batch: BuildQuotaBatch): Promise<void> {
    return closeBuildQuotaSlots(this, batch);
  }

  async annotate(executionId: string, fields: Partial<Record<ExecField, FieldValue>>): Promise<void> {
    await this.tx(async () => this.setFields(executionId, fields));
  }

  async advance(
    executionId: string,
    to: Execution["state"],
    fields: Partial<Record<ExecField, FieldValue>> = {},
  ): Promise<void> {
    await flow.advance(this, executionId, to, fields);
  }

  async accept(
    executionId: string,
    receipt: Receipt,
    artifacts: readonly Artifact[],
    scores: readonly Score[],
    outbox: readonly OutboxOp[],
    item: Card | null,
    fields: Partial<Record<ExecField, FieldValue>> = {},
  ): Promise<void> {
    await flow.accept(this, executionId, receipt, artifacts, scores, outbox, item, fields);
  }

  async finish(
    executionId: string,
    to: "failed" | "cancelled" | "uncertain",
    reason: string,
    outbox: readonly OutboxOp[] = [],
    item: Card | null = null,
  ): Promise<void> {
    await flow.finish(this, executionId, to, reason, outbox, item);
  }

  async newGeneration(cardId: string, cursor: Cursor, invalidateFrom: Phase, reason: string): Promise<number> {
    return flow.newGeneration(this, cardId, cursor, invalidateFrom, reason);
  }

  async receiptOf(executionId: string): Promise<Receipt | null> {
    return flow.receiptOf(this, executionId);
  }

  async scores(executionId: string): Promise<Score[]> {
    return flow.scoresOf(this, executionId);
  }

  async recordSelection(row: SelectionRow, outbox: readonly OutboxOp[], item: Card): Promise<void> {
    await board.recordSelection(this, row, outbox, item);
  }

  async selection(cardId: string, generation: number, phase: Phase, attempt: number): Promise<SelectionRow | null> {
    return board.selection(this, cardId, generation, phase, attempt);
  }

  async winner(cardId: string, phase: Phase): Promise<SelectionRow | null> {
    return board.winner(this, cardId, phase);
  }

  async selections(since = 0): Promise<SelectionRow[]> {
    return board.selections(this, since);
  }

  async appendEvents(
    executionId: string,
    startOffset: number,
    rows: readonly [number, string, Record<string, unknown>][],
  ): Promise<number> {
    return flow.appendEvents(this, executionId, startOffset, rows);
  }

  async turnEvents(executionId: string): Promise<TurnEvent[]> {
    return flow.turnEvents(this, executionId);
  }

  async phaseExecutions(cardId: string, generation: number, phase: Phase): Promise<Placed<Execution>[]> {
    return this.placed(await flow.phaseExecutions(this, cardId, generation, phase));
  }

  async phaseSelections(cardId: string, generation: number, phase: Phase): Promise<Placed<SelectionRow>[]> {
    return this.placed(await board.phaseSelections(this, cardId, generation, phase));
  }

  async unexportedExecutions(limit = 50): Promise<Placed<Execution>[]> {
    return this.placed(await flow.unexportedExecutions(this, limit));
  }

  async unexportedSelections(limit = 50): Promise<Placed<SelectionRow>[]> {
    return this.placed(await board.unexportedSelections(this, limit));
  }

  async unscoredSelections(limit = 50): Promise<Placed<SelectionRow>[]> {
    return this.placed(await board.unscoredSelections(this, limit));
  }

  async markExported(executionIds: readonly string[], selectionIds: readonly string[]): Promise<void> {
    await flow.markExported(this, executionIds, selectionIds);
  }

  async unmeasuredExecutions(limit = 50): Promise<Placed<Execution>[]> {
    return this.placed(await flow.unmeasuredExecutions(this, limit));
  }

  async unmeasuredSelections(limit = 50): Promise<Placed<SelectionRow>[]> {
    return this.placed(await board.unmeasuredSelections(this, limit));
  }

  async markMetricsExported(executionIds: readonly string[], selectionIds: readonly string[]): Promise<void> {
    await flow.markMetricsExported(this, executionIds, selectionIds);
  }

  async markScoresExported(selectionIds: readonly string[]): Promise<void> {
    await flow.markScoresExported(this, selectionIds);
  }

  async resetExport(cardId: string): Promise<number> {
    return flow.resetExport(this, cardId);
  }

  async saveArtifact(artifact: Artifact): Promise<void> {
    await this.tx(async () => this.putArtifact(artifact));
  }

  async getArtifact(artifactId: string): Promise<Artifact> {
    const row = await this.q.get<Record<string, unknown>>(
      `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE id = ?`,
      artifactId,
    );
    if (!row) throw new KeyError(artifactId);
    return artifactFrom(row);
  }

  async receipts(cardId: string): Promise<{ receipt_id: string }[]> {
    return this.q.all<{ receipt_id: string }>(
      "SELECT id AS receipt_id FROM receipts WHERE card_id = ? ORDER BY seq",
      cardId,
    );
  }

  async artifactsOf(executionId: string): Promise<Artifact[]> {
    const rows = await this.q.all<Record<string, unknown>>(
      `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE execution_id = ? ORDER BY seq`,
      executionId,
    );
    return rows.map(artifactFrom);
  }

  async markEvent(source: string, eventId: string, cardId: string, kind: string, outcome: string): Promise<boolean> {
    return board.markEvent(this, source, eventId, cardId, kind, outcome);
  }

  async seenEvent(source: string, eventId: string): Promise<boolean> {
    return board.seenEvent(this, source, eventId);
  }

  async enqueue(ops: readonly OutboxOp[], item: Card | null = null): Promise<void> {
    await board.enqueue(this, ops, item);
  }

  async enqueueBuildRoundComment(op: OutboxOp): Promise<void> {
    await board.enqueueBuildRoundComment(this, op);
  }

  async dueOutbox(): Promise<OutboxOp[]> {
    return board.dueOutbox(this);
  }

  async hasPending(cardId: string, kind: string): Promise<boolean> {
    return board.hasPending(this, cardId, kind);
  }

  async outboxDone(key: string, remoteRef: string): Promise<void> {
    await board.outboxDone(this, key, remoteRef);
  }

  async outboxFailed(key: string, error: string, retryAt: number): Promise<void> {
    await board.outboxFailed(this, key, error, retryAt);
  }

  async setQuota(harness: string, until: number, reason: string): Promise<void> {
    await board.setQuota(this, harness, until, reason);
  }

  async activeQuotas(): Promise<Record<string, QuotaRow>> {
    return board.activeQuotas(this);
  }

  async addProblem(
    cardId: string,
    executionId: string | null,
    kind: string,
    signature: string,
    summary: string,
  ): Promise<void> {
    await board.addProblem(this, cardId, executionId, kind, signature, summary);
  }

  async problems(since = 0, cardId?: string): Promise<(ProblemRow & { issue: string })[]> {
    const rows = await board.problems(this, since, cardId);
    const placed: (ProblemRow & { issue: string })[] = [];
    for (const row of rows) {
      const card = await this.getCard(row.card_id);
      placed.push({ ...row, issue: card ? `${card.repo}#${card.issue_number}` : row.card_id });
    }
    return placed;
  }

  async recordPrCheck(cardId: string, sha: string, state: string): Promise<void> {
    await board.recordPrCheck(this, cardId, sha, state);
  }

  async prChecks(cardId: string): Promise<[string, string, number][]> {
    return board.prChecks(this, cardId);
  }
}

/** Opens a writer on the state of `instance`: the one the configuration names and the install stamped. */
export async function openStore(url: string, instance: string, clock?: () => number): Promise<Store> {
  const store = new Store(new Db(url), clock);
  await store.migrate(instance);
  return store;
}

/** Opens a writer only to apply the migrations of this release under `instance`, in one statement of a lifetime. */
export async function migrateStore(url: string, instance: string): Promise<number> {
  const store = new Store(new Db(url));
  try {
    return await store.migrate(instance);
  } finally {
    await store.close();
  }
}

export { newCard, numbered };
