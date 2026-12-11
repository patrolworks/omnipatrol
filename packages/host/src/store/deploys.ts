/** What was asked of the deploy service: one row for each card and merge commit. */

import { DEPLOY_COLUMNS } from "./columns.ts";
import type { StoreDb } from "./context.ts";
import { date, nullableSeconds, seconds } from "./db.ts";

export type DeployState = "requested" | "ok" | "needs_confirm" | "failed";

export type DeployRow = {
  card_id: string;
  sha: string;
  request_id: string;
  state: DeployState;
  confirm: boolean;
  requested_by: string;
  requested_at: number;
  finished_at: number | null;
  message: string | null;
};

type Raw = Omit<DeployRow, "confirm"> & { confirm: boolean };

const read = (row: Record<string, unknown>): DeployRow => ({
  card_id: String(row.card_id),
  sha: String(row.sha),
  request_id: String(row.request_id),
  state: String(row.state) as DeployState,
  confirm: row.confirm === true,
  requested_by: String(row.requested_by),
  requested_at: seconds(row.requested_at),
  finished_at: nullableSeconds(row.finished_at),
  message: row.message == null ? null : String(row.message),
});

export type AskDeploy = { cardId: string; sha: string; requestId: string; confirm: boolean; by: string };

/**
 * A new request, or a failed or unconfirmed one asked again. `waiting` when one is already out, `deployed` when this
 * commit is installed.
 */
export async function askDeploy(db: StoreDb, ask: AskDeploy): Promise<"asked" | "waiting" | "deployed"> {
  return db.tx(async () => {
    const found = await db.q.get<{ state: DeployState }>(
      "SELECT state FROM deploys WHERE card_id = ? AND sha = ?",
      ask.cardId,
      ask.sha,
    );
    if (found?.state === "requested") return "waiting";
    if (found?.state === "ok") return "deployed";
    await db.q.run(
      `INSERT INTO deploys(card_id, sha, request, state, confirm, requested_by, requested_at)
       VALUES (?,?,?,'requested',?,?,?)
       ON CONFLICT (card_id, sha) DO UPDATE SET request = excluded.request, state = 'requested',
         confirm = excluded.confirm, requested_by = excluded.requested_by, requested_at = excluded.requested_at,
         finished_at = NULL, message = NULL`,
      ask.cardId,
      ask.sha,
      ask.requestId,
      ask.confirm,
      ask.by,
      date(db.now()),
    );
    return "asked";
  });
}

/** What the service answered. Null when no row carries that request. */
export async function finishDeploy(
  db: StoreDb,
  requestId: string,
  state: Exclude<DeployState, "requested">,
  message: string,
): Promise<DeployRow | null> {
  await db.q.run(
    "UPDATE deploys SET state = ?, message = ?, finished_at = ? WHERE request = ?",
    state,
    message,
    date(db.now()),
    requestId,
  );
  const row = await db.q.get<Raw>(`SELECT ${DEPLOY_COLUMNS} FROM deploys WHERE request = ?`, requestId);
  return row ? read(row) : null;
}

export async function latestDeploy(db: StoreDb, cardId: string): Promise<DeployRow | null> {
  return latestDeployIn(db, cardId);
}

/** The same, for a reader that holds only the querier, inside a transaction of its own. */
export async function latestDeployIn(db: StoreDb, cardId: string): Promise<DeployRow | null> {
  const row = await db.q.get<Record<string, unknown>>(
    `SELECT ${DEPLOY_COLUMNS} FROM deploys WHERE card_id = ? ORDER BY requested_at DESC, id DESC LIMIT 1`,
    cardId,
  );
  return row ? read(row) : null;
}
