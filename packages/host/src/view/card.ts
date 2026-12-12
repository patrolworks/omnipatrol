/** The console's view of a card, projected from the rows read in one snapshot. Pure after the read. */

import { PHASES, type Phase } from "@omnipatrol/kernel";
import type { Execution, Score } from "../store/rows.ts";
import type { Store } from "../store/store.ts";
import { type CardRows, cardRows, type SummaryRow, summaryRows } from "../store/view-queries.ts";
import { deployOf } from "./deploy.ts";
import type { Candidate, CardSummary, CardView, Finding, PrView, Review, Round, Run, StageView } from "./types.ts";
import { verdictOf } from "./verdict.ts";

function summaryOf(row: SummaryRow): CardSummary {
  return {
    card: row.card_id,
    repo: row.repo,
    issue: row.issue_source === "native" ? (row.remote_number ?? null) : row.issue_number,
    ...(row.issue_source === "native"
      ? {
          native: {
            url: row.remote_url ?? null,
            sync: row.remote_url ? ("linked" as const) : row.destination ? ("pending" as const) : ("local" as const),
          },
        }
      : {}),
    title: row.title,
    workflow: row.workflow,
    stage: row.accepted_stage,
    state: row.state,
    reason: row.reason,
    updatedAt: row.updated_at,
  };
}

/** Every card of the board, newest first. */
export async function cardSummaries(store: Store): Promise<CardSummary[]> {
  return (await summaryRows(store)).map(summaryOf);
}

/** One card, or null when it does not exist. */
export async function cardView(store: Store, cardId: string): Promise<CardView | null> {
  const rows = await cardRows(store, cardId);
  return rows ? project(rows) : null;
}

/** The persisted kinds of each execution, in the order they were written and without repetition. */
function artifactKinds(rows: CardRows): Map<string, string[]> {
  const kinds = new Map<string, string[]>();
  for (const artifact of rows.artifacts) {
    const list = kinds.get(artifact.execution_id) ?? [];
    if (!list.includes(artifact.kind)) list.push(artifact.kind);
    kinds.set(artifact.execution_id, list);
  }
  return kinds;
}

/**
 * The current execution of a slot: the accepted one, else the highest infra retry; on a tie the last written wins.
 * The array is already in `created_at, rowid` order.
 */
function pick(executions: readonly Execution[]): Execution | null {
  const accepted = executions.filter((execution) => execution.state === "accepted");
  if (accepted.length > 0) return accepted[accepted.length - 1] ?? null;
  let chosen: Execution | null = null;
  for (const execution of executions) {
    if (!chosen || execution.infra_retry >= chosen.infra_retry) chosen = execution;
  }
  return chosen;
}

function toRun(execution: Execution, kinds: Map<string, string[]>): Run {
  return {
    executionId: execution.execution_id,
    harness: execution.harness,
    model: execution.model,
    modelEffective: execution.model_effective,
    effort: execution.effort,
    profile: execution.profile,
    profileHash: execution.profile_hash,
    skillsUsed: execution.skills_used,
    configHash: execution.config_hash,
    inputs: execution.inputs.map((ref) => ({ kind: ref.kind, id: ref.id, sha256: ref.sha256 })),
    memoryUsed: execution.inputs.some((ref) => ref.kind === "memory"),
    contextUsed: execution.inputs.some((ref) => ["context", "codebase", "repo"].includes(ref.kind)),
    cacheReadTokens: execution.cache_read_input_tokens,
    cacheWriteTokens: execution.cache_write_input_tokens,
    reasoningTokens: execution.reasoning_output_tokens,
    state: execution.state,
    attempt: execution.attempt,
    infraRetry: execution.infra_retry,
    startedAt: execution.started_at,
    seconds: execution.run_seconds,
    tokens: execution.input_tokens + execution.output_tokens,
    costUsd: execution.cost_usd,
    reason: execution.reason,
    artifacts: kinds.get(execution.execution_id) ?? [],
  };
}

function findingOf(value: unknown): Finding | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const severity = item.severity;
  if (severity !== "blocking" && severity !== "major" && severity !== "minor") return null;
  if (typeof item.category !== "string" || typeof item.summary !== "string") return null;
  return {
    severity,
    category: item.category,
    summary: item.summary,
    location: typeof item.location === "string" ? item.location : null,
  };
}

type ReceiptData = { summary: string; findings: Finding[] };

function receiptData(json: string): ReceiptData | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if (typeof data.summary !== "string" || !Array.isArray(data.findings)) return null;
  const findings: Finding[] = [];
  for (const item of data.findings) {
    const finding = findingOf(item);
    if (finding) findings.push(finding);
  }
  return { summary: data.summary, findings };
}

/**
 * A review keeps its run fields even when no usable receipt is there; only the receipt fields fall back to empty.
 * Scores are shown only in a round that has a decision.
 */
function toReview(run: Run, receipt: string | undefined, scores: readonly Score[], decided: boolean): Review {
  const data = receipt === undefined ? null : receiptData(receipt);
  if (!data) return { ...run, summary: null, findings: [], scores: [] };
  return { ...run, summary: data.summary, findings: data.findings, scores: decided ? [...scores] : [] };
}

type RoundKey = { generation: number; attempt: number };

function roundKeys(executions: readonly Execution[], phase: Phase): RoundKey[] {
  const producer = phase.toLowerCase();
  const reviewer = `${producer}-review`;
  const keys = new Map<string, RoundKey>();
  for (const execution of executions) {
    if (execution.stage !== producer && execution.stage !== reviewer) continue;
    const key = `${execution.generation}:${execution.attempt}`;
    if (!keys.has(key)) keys.set(key, { generation: execution.generation, attempt: execution.attempt });
  }
  return [...keys.values()].sort((a, b) => a.generation - b.generation || a.attempt - b.attempt);
}

function projectRound(
  rows: CardRows,
  kinds: Map<string, string[]>,
  phase: Phase,
  key: RoundKey,
  pendingReason: string,
): Round {
  const producer = phase.toLowerCase();
  const reviewer = `${producer}-review`;
  const inRound = rows.executions.filter(
    (execution) => execution.generation === key.generation && execution.attempt === key.attempt,
  );
  const producerRuns = inRound.filter((execution) => execution.stage === producer);
  const reviewerRuns = inRound.filter((execution) => execution.stage === reviewer);
  const slots = [...new Set(producerRuns.map((execution) => execution.slot))].sort();
  const decision =
    rows.selections.find(
      (selection) =>
        selection.row.generation === key.generation &&
        selection.row.phase === phase &&
        selection.row.attempt === key.attempt,
    ) ?? null;

  const candidates = slots.map((slot): Candidate => {
    const own = producerRuns.filter((execution) => execution.slot === slot);
    const current = pick(own);
    if (!current) throw new Error(`${rows.card.card_id}: slot ${slot} has no producer execution`);
    const earlier = own
      .filter((execution) => execution !== current)
      .sort((a, b) => a.infra_retry - b.infra_retry)
      .map((execution) => toRun(execution, kinds));

    const reviewOwn = reviewerRuns.filter((execution) => execution.slot === slot);
    const currentReview = pick(reviewOwn);
    const review = currentReview
      ? toReview(
          toRun(currentReview, kinds),
          rows.receipts.get(currentReview.execution_id),
          rows.scores.get(currentReview.execution_id) ?? [],
          decision !== null,
        )
      : null;
    const earlierReviews = reviewOwn
      .filter((execution) => execution !== currentReview)
      .sort((a, b) => a.infra_retry - b.infra_retry)
      .map((execution) => toRun(execution, kinds));

    let total: number | null = null;
    let eligible: boolean | null = null;
    let ineligibleReason = "";
    if (decision && current.state === "accepted" && Object.hasOwn(decision.row.eligible, slot)) {
      total = decision.row.totals[slot] ?? null;
      eligible = decision.row.eligible[slot] ?? null;
      ineligibleReason = decision.row.reasons[slot] ?? "";
    }

    return {
      slot,
      run: toRun(current, kinds),
      earlier,
      review,
      earlierReviews,
      total,
      eligible,
      ineligibleReason,
      winner: decision != null && decision.row.winner_slot === slot,
    };
  });

  return {
    generation: key.generation,
    attempt: key.attempt,
    candidates,
    verdict: decision ? verdictOf(decision.row, slots, "") : verdictOf(null, slots, pendingReason),
    invalidated: decision ? decision.invalidated : null,
  };
}

function prOf(rows: CardRows): PrView | null {
  const number = rows.card.pr_number;
  if (number == null) return null;
  const branchDelivery = rows.card.delivery_kind === "branch" || number < 0;
  const status: PrView["status"] =
    rows.card.state === "done" ? "merged" : rows.card.state === "cancelled" ? "cancelled" : "open";
  return {
    number: Math.abs(number),
    url: branchDelivery ? "" : (rows.card.pr_url ?? `https://github.com/${rows.card.repo}/pull/${number}`),
    ...(branchDelivery ? { branch: rows.card.pr_url ?? `patrol/issue-${rows.card.card_id}` } : {}),
    checks: rows.checks,
    status,
  };
}

function project(rows: CardRows): CardView {
  const kinds = artifactKinds(rows);
  const groups = PHASES.map((phase) => ({ phase, rounds: roundKeys(rows.executions, phase) }));
  const lastPhase = groups.reduce((last, group, index) => (group.rounds.length > 0 ? index : last), -1);
  const stages: StageView[] = groups.map((group, index) => ({
    phase: group.phase,
    rounds: group.rounds.map((key, roundIndex) =>
      projectRound(
        rows,
        kinds,
        group.phase,
        key,
        index === lastPhase && roundIndex === group.rounds.length - 1 ? rows.card.reason : "",
      ),
    ),
  }));
  return {
    workflow: rows.card.workflow,
    summary: summaryOf(rows.card),
    stages,
    pr: prOf(rows),
    deploy: deployOf(rows.deploy),
  };
}
