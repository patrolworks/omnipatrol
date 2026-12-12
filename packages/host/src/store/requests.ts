import type { Querier } from "./db.ts";
import { date } from "./db.ts";
import type { BoardRequest } from "./rows.ts";

/** A request that did something less than `windowSeconds` ago, with the same kind, card and argument. */
export async function repeatedRequest(
  q: Querier,
  request: BoardRequest,
  now: number,
  windowSeconds = 60,
): Promise<boolean> {
  const row = await q.get(
    `SELECT 1 FROM board_requests
     WHERE id < ? AND kind = ? AND repo = ? AND issue_number = ? AND COALESCE(argument, '') = COALESCE(?, '')
       AND handled_at IS NOT NULL AND handled_at >= ?
       AND outcome NOT LIKE 'ignored%' AND outcome NOT LIKE 'refused%'
     LIMIT 1`,
    request.id,
    request.kind,
    request.repo,
    request.issue_number,
    request.argument,
    date(now - windowSeconds),
  );
  return row !== null;
}
