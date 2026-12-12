/** Read-only queries behind the console's card view. One card is read in one transaction. */

import { selectionFrom } from "./board.ts";
import { CARD_COLUMNS, EXECUTION_COLUMNS, SELECTION_COLUMNS } from "./columns.ts";
import type { StoreDb } from "./context.ts";
import { seconds } from "./db.ts";
import { type DeployRow, latestDeployIn } from "./deploys.ts";
import {
  type DeliveryKind,
  type Execution,
  executionFrom,
  type IssueSource,
  type Score,
  type SelectionRow,
} from "./rows.ts";

export type SummaryRow = {
  card_id: string;
  repo: string;
  issue_number: number;
  issue_source: IssueSource;
  delivery_kind: DeliveryKind;
  workflow: string;
  title: string;
  accepted_stage: string;
  state: string;
  reason: string;
  updated_at: number;
  destination?: string | null;
  remote_url?: string | null;
  remote_number?: number | null;
};

export type CardRow = SummaryRow & { pr_number: number | null; pr_url: string | null };

export type CardRows = {
  card: CardRow;
  executions: Execution[];
  artifacts: { execution_id: string; kind: string }[];
  receipts: Map<string, string>;
  scores: Map<string, Score[]>;
  selections: { row: SelectionRow; invalidated: string | null }[];
  checks: string | null;
  deploy: DeployRow | null;
};

function summaryFrom(row: Record<string, unknown>): SummaryRow {
  const issueSource: IssueSource = row.issue_source === "native" ? "native" : "forge";
  const deliveryKind: DeliveryKind = row.delivery_kind === "branch" ? "branch" : "pr";
  return {
    card_id: String(row.card_id),
    repo: String(row.repo),
    issue_number: Number(row.issue_number),
    issue_source: issueSource,
    delivery_kind: deliveryKind,
    workflow: typeof row.workflow === "string" ? row.workflow : "",
    title: String(row.title),
    accepted_stage: String(row.accepted_stage),
    state: String(row.state),
    reason: String(row.reason),
    updated_at: seconds(row.updated_at),
    ...(issueSource === "native"
      ? {
          destination: typeof row.destination === "string" ? row.destination : null,
          remote_url: typeof row.remote_url === "string" ? row.remote_url : null,
          remote_number: row.remote_number == null ? null : Number(row.remote_number),
        }
      : {}),
  };
}

/** The cards of the board, newest first. */
export async function summaryRows(db: StoreDb): Promise<SummaryRow[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${CARD_COLUMNS}, destination, remote_url, remote_number
     FROM cards LEFT JOIN native_issues ON native_issues.card_id = cards.id
     ORDER BY updated_at DESC, cards.id`,
  );
  return rows.map(summaryFrom);
}

/** Everything the view needs of one card, read inside one transaction so a writer cannot mix two moments. */
export async function cardRows(db: StoreDb, cardId: string): Promise<CardRows | null> {
  return db.tx(async () => {
    const row = await db.q.get<Record<string, unknown>>(
      `SELECT ${CARD_COLUMNS}, destination, remote_url, remote_number, native_deliveries.url AS pr_url
       FROM cards LEFT JOIN native_issues ON native_issues.card_id = cards.id LEFT JOIN native_deliveries ON native_deliveries.card_id = cards.id
       WHERE cards.id = ?`,
      cardId,
    );
    if (!row) return null;
    const card: CardRow = {
      ...summaryFrom(row),
      pr_number: row.pr_number == null ? null : Number(row.pr_number),
      pr_url: typeof row.pr_url === "string" ? row.pr_url : null,
    };

    const executions = (
      await db.q.all<Record<string, unknown>>(
        `SELECT ${EXECUTION_COLUMNS} FROM executions WHERE card_id = ? ORDER BY created_at, seq`,
        cardId,
      )
    ).map(executionFrom);

    const artifacts = (
      await db.q.all<Record<string, unknown>>(
        "SELECT execution_id, artifact_kind AS kind FROM artifacts WHERE card_id = ? AND execution_id IS NOT NULL ORDER BY seq",
        cardId,
      )
    ).map((artifact) => ({ execution_id: String(artifact.execution_id), kind: String(artifact.kind) }));

    const receipts = new Map<string, string>();
    const receiptRows = await db.q.all<Record<string, unknown>>(
      "SELECT execution_id, result_json FROM receipts WHERE card_id = ? ORDER BY seq",
      cardId,
    );
    for (const receipt of receiptRows) receipts.set(String(receipt.execution_id), String(receipt.result_json));

    const scores = new Map<string, Score[]>();
    const scoreRows = await db.q.all<Record<string, unknown>>(
      `SELECT execution_id, category, score, evidence FROM scores
       WHERE execution_id IN (SELECT id FROM executions WHERE card_id = ?) ORDER BY category`,
      cardId,
    );
    for (const score of scoreRows) {
      const executionId = String(score.execution_id);
      const list = scores.get(executionId) ?? [];
      list.push({ category: String(score.category), score: Number(score.score), evidence: String(score.evidence) });
      scores.set(executionId, list);
    }

    const selections = (
      await db.q.all<Record<string, unknown>>(
        `SELECT ${SELECTION_COLUMNS} FROM selections WHERE card_id = ? ORDER BY created_at, seq`,
        cardId,
      )
    ).map((selection) => ({
      row: selectionFrom(selection),
      invalidated: selection.invalidated_reason == null ? null : String(selection.invalidated_reason),
    }));

    const check = await db.q.get<{ state: unknown }>(
      "SELECT state FROM pr_checks WHERE card_id = ? ORDER BY happened_at DESC, seq DESC LIMIT 1",
      cardId,
    );

    const deploy = await latestDeployIn(db, cardId);

    return {
      card,
      executions,
      artifacts,
      receipts,
      scores,
      selections,
      checks: check ? String(check.state) : null,
      deploy,
    };
  }, "repeatable read");
}
