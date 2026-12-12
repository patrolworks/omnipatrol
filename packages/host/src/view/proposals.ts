import type { Store } from "../store/store.ts";
import type { ProposalView } from "./types.ts";

/** All pending proposals and the 20 most recently decided ones. */
export async function proposalsOf(store: Store): Promise<ProposalView[]> {
  return (await store.q.all(`
    WITH proposals AS (
      SELECT c.id AS card, c.repo, c.title, c.body, c.state,
        CASE WHEN c.state = 'discarded' THEN 'discarded'
             WHEN c.accepted_stage = 'Backlog' AND c.state IN ('idle', 'cancelled') THEN 'pending'
             ELSE 'started' END AS decision,
        CASE WHEN c.state = 'discarded' THEN c.reason ELSE NULL END AS "decidedReason",
        (SELECT id FROM improve_runs WHERE card_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1)::int AS "runId",
        n.remote_url AS "issueUrl",
        COALESCE(
          (SELECT extract(epoch FROM created_at)::int FROM improve_runs WHERE card_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1),
          extract(epoch FROM c.updated_at)::int
        ) AS "createdAt",
        extract(epoch FROM c.updated_at)::int AS "updatedAt"
      FROM cards c LEFT JOIN native_issues n ON n.card_id = c.id
      WHERE c.origin = 'proposal'
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY decision = 'pending' ORDER BY "updatedAt" DESC, card DESC) AS rank
      FROM proposals
    )
    SELECT card, repo, title, body, state, decision, "decidedReason", "runId", "issueUrl", "createdAt", "updatedAt"
    FROM ranked WHERE decision = 'pending' OR rank <= 20
    ORDER BY decision = 'pending' DESC, "updatedAt" DESC, card DESC
  `)) as ProposalView[];
}
