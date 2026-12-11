/** Reviews asked of a provider on a delivery: one row for each provider and head commit. */

import { PULL_REVIEW_COLUMNS } from "./columns.ts";
import type { StoreDb } from "./context.ts";
import { date, jsonText, nullableSeconds, seconds } from "./db.ts";

export type PullReviewState = "requested" | "done" | "failed";

export type PullReviewRow = {
  card_id: string;
  provider: string;
  head_sha: string;
  state: PullReviewState;
  requested_at: number;
  finished_at: number | null;
  request_ref: string | null;
  findings: unknown[] | null;
  reason: string | null;
};

const read = (row: Record<string, unknown>): PullReviewRow => ({
  card_id: String(row.card_id),
  provider: String(row.provider),
  head_sha: String(row.head_sha),
  state: String(row.state) as PullReviewState,
  requested_at: seconds(row.requested_at),
  finished_at: nullableSeconds(row.finished_at),
  request_ref: row.request_ref == null ? null : String(row.request_ref),
  findings: row.findings_json == null ? null : (JSON.parse(jsonText(row.findings_json)) as unknown[]),
  reason: row.reason == null ? null : String(row.reason),
});

export async function pullReviewOf(
  db: StoreDb,
  cardId: string,
  provider: string,
  head: string,
): Promise<PullReviewRow | null> {
  const row = await db.q.get<Record<string, unknown>>(
    `SELECT ${PULL_REVIEW_COLUMNS} FROM pull_reviews WHERE card_id = ? AND provider = ? AND head_sha = ?`,
    cardId,
    provider,
    head,
  );
  return row ? read(row) : null;
}

export async function pullReviewsOf(db: StoreDb, cardId: string): Promise<PullReviewRow[]> {
  return (
    await db.q.all<Record<string, unknown>>(
      `SELECT ${PULL_REVIEW_COLUMNS} FROM pull_reviews WHERE card_id = ? ORDER BY requested_at, provider, head_sha`,
      cardId,
    )
  ).map(read);
}

export async function requestedPullReviews(db: StoreDb): Promise<PullReviewRow[]> {
  return (
    await db.q.all<Record<string, unknown>>(
      `SELECT ${PULL_REVIEW_COLUMNS} FROM pull_reviews WHERE state = 'requested' ORDER BY requested_at, card_id, provider`,
    )
  ).map(read);
}

/** A new request, or a failed one asked again. Null when the request already stands (asked, or answered). */
export async function savePullReview(
  db: StoreDb,
  cardId: string,
  provider: string,
  head: string,
): Promise<PullReviewRow | null> {
  const found = await pullReviewOf(db, cardId, provider, head);
  if (found && found.state !== "failed") return null;
  await db.q.run(
    `INSERT INTO pull_reviews(card_id, provider, head_sha, state, requested_at)
     VALUES (?,?,?,'requested',?)
     ON CONFLICT (card_id, provider, head_sha) DO UPDATE SET state = 'requested', requested_at = excluded.requested_at,
       finished_at = NULL, request_ref = NULL, findings_json = NULL, reason = NULL`,
    cardId,
    provider,
    head,
    date(db.now()),
  );
  return pullReviewOf(db, cardId, provider, head);
}

export async function setPullReviewRef(db: StoreDb, row: PullReviewRow, ref: string): Promise<void> {
  await db.q.run(
    "UPDATE pull_reviews SET request_ref = ? WHERE card_id = ? AND provider = ? AND head_sha = ?",
    ref,
    row.card_id,
    row.provider,
    row.head_sha,
  );
}

export async function finishPullReview(
  db: StoreDb,
  row: PullReviewRow,
  state: "done" | "failed",
  findings: unknown[] | null,
  reason: string | null,
): Promise<void> {
  await db.q.run(
    `UPDATE pull_reviews SET state = ?, finished_at = ?, findings_json = ?::text::jsonb, reason = ?
     WHERE card_id = ? AND provider = ? AND head_sha = ? AND state = 'requested'`,
    state,
    date(db.now()),
    findings == null ? null : JSON.stringify(findings),
    reason,
    row.card_id,
    row.provider,
    row.head_sha,
  );
}
