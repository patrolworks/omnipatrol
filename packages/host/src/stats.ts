/** Scoreboard across issues: how each candidate configuration did, per phase and rubric version. */

import { isReview, PHASES, type Phase, phaseOf, reviewerOf } from "@omnipatrol/kernel";
import type { Execution } from "./store/rows.ts";
import type { Store } from "./store/store.ts";

export type StatRow = {
  phase: string;
  config: string;
  rubric: string;
  runs: number;
  eligible_rate: number | null;
  win_rate: number | null;
  mean_latency_seconds: number | null;
  p90_latency_seconds: number | null;
  mean_tokens: number | null;
  categories: Record<string, { mean: number | null; stdev: number }>;
};

export type IssueStat = {
  card_id: string;
  issue: string;
  state: string;
  generation: number;
  merged: boolean;
  attempts: Record<string, number>;
  no_winner_rounds: number;
  pr_ci_failures: number;
  candidate_ci_failures: number;
  turns: number;
  failed_turns: number;
  tokens: number;
  cost_usd: number | null;
  lead_seconds: number | null;
  problems: Record<string, number>;
};

export function configKey(execution: Execution): string {
  const memory = execution.inputs.some((input) => input.kind === "memory") ? " +memory" : "";
  const effort = execution.effort ? ` (${execution.effort})` : "";
  return `${execution.harness}/${execution.model}${effort} profile ${execution.profile_hash.slice(0, 8)}${memory}`;
}

export async function stats(
  store: Store,
  phase: Phase | null = null,
  since = 0,
  rubric: string | null = null,
): Promise<StatRow[]> {
  const rows = new Map<string, MutableStat>();
  for (const selection of await store.selections(since)) {
    if ((phase && selection.phase !== phase) || (rubric && !selection.rubric_sha256.startsWith(rubric))) continue;
    const execs = (await store.executions(selection.card_id)).filter(
      (execution) =>
        execution.generation === selection.generation &&
        phaseOf(execution.stage) === selection.phase &&
        execution.attempt === selection.attempt &&
        execution.state === "accepted",
    );
    for (const producer of execs) {
      if (isReview(producer.stage) || producer.result_status !== "succeeded") continue;
      const key = `${selection.phase}\0${configKey(producer)}\0${selection.rubric_sha256}`;
      const row = rows.get(key) ?? new MutableStat(selection.phase, configKey(producer), selection.rubric_sha256);
      rows.set(key, row);
      row.runs += 1;
      row.eligible += selection.eligible[producer.slot] ? 1 : 0;
      row.wins += selection.winner_execution_id === producer.execution_id ? 1 : 0;
      if (producer.run_seconds != null) row.seconds.push(producer.run_seconds);
      row.tokens.push(producer.input_tokens + producer.output_tokens);
      const review = execs.find(
        (execution) => execution.stage === reviewerOf(selection.phase) && execution.slot === producer.slot,
      );
      for (const score of review ? await store.scores(review.execution_id) : []) {
        const list = row.scores.get(score.category) ?? [];
        list.push(score.score);
        row.scores.set(score.category, list);
      }
    }
  }
  return [...rows.values()]
    .sort(
      (left, right) =>
        left.phase.localeCompare(right.phase) || right.wins - left.wins || left.config.localeCompare(right.config),
    )
    .map((row) => row.asDict());
}

export async function issueStats(store: Store, since = 0): Promise<IssueStat[]> {
  const selections = await store.selections(since);
  const out: IssueStat[] = [];
  for (const item of await store.cards()) {
    const execs = await store.executions(item.card_id);
    if (execs.length === 0 || Math.max(...execs.map((execution) => execution.created_at)) < since) continue;
    const sels = selections.filter((selection) => selection.card_id === item.card_id);
    const problems: Record<string, number> = {};
    for (const problem of await store.problems(0, item.card_id))
      problems[problem.kind] = (problems[problem.kind] ?? 0) + 1;
    const costs = execs.flatMap((execution) => (execution.cost_usd == null ? [] : [execution.cost_usd]));
    const first = Math.min(...execs.map((execution) => execution.created_at));
    const attempts: Record<string, number> = {};
    for (const name of PHASES) attempts[name] = sels.filter((selection) => selection.phase === name).length;
    out.push({
      card_id: item.card_id,
      issue: `${item.repo}#${item.issue_number}`,
      state: item.state,
      generation: item.generation,
      merged: item.state === "done",
      attempts,
      no_winner_rounds: sels.filter((selection) => selection.winner_slot == null).length,
      pr_ci_failures: (await store.prChecks(item.card_id)).filter(([, checkState]) => checkState === "failure").length,
      candidate_ci_failures: execs.filter(
        (execution) => execution.checks_state === "failure" || execution.checks_state === "infra",
      ).length,
      turns: execs.length,
      failed_turns: execs.filter((execution) => execution.state === "failed").length,
      tokens: execs.reduce((sum, execution) => sum + execution.input_tokens + execution.output_tokens, 0),
      cost_usd:
        costs.length > 0
          ? roundN(
              costs.reduce((sum, cost) => sum + cost, 0),
              4,
            )
          : null,
      lead_seconds: item.state === "done" ? item.state_since - first : null,
      problems,
    });
  }
  return out.sort((left, right) => left.card_id.localeCompare(right.card_id));
}

class MutableStat {
  runs = 0;
  eligible = 0;
  wins = 0;
  seconds: number[] = [];
  tokens: number[] = [];
  scores = new Map<string, number[]>();

  constructor(
    readonly phase: string,
    readonly config: string,
    readonly rubric: string,
  ) {}

  asDict(): StatRow {
    const categories: StatRow["categories"] = {};
    for (const key of [...this.scores.keys()].sort()) {
      const values = this.scores.get(key) ?? [];
      categories[key] = { mean: mean(values), stdev: values.length > 1 ? roundN(pstdev(values), 2) : 0 };
    }
    const sorted = [...this.seconds].sort((left, right) => left - right);
    return {
      phase: this.phase,
      config: this.config,
      rubric: this.rubric.slice(0, 12),
      runs: this.runs,
      eligible_rate: this.runs ? roundN(this.eligible / this.runs, 2) : null,
      win_rate: this.runs ? roundN(this.wins / this.runs, 2) : null,
      mean_latency_seconds: mean(this.seconds),
      p90_latency_seconds: sorted.length > 0 ? (sorted[Math.trunc(0.9 * (sorted.length - 1))] ?? null) : null,
      mean_tokens: mean(this.tokens),
      categories,
    };
  }
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return roundN(values.reduce((sum, value) => sum + value, 0) / values.length, 1);
}

function pstdev(values: number[]): number {
  const avg = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / values.length);
}

/** Banker's rounding (half to even), so a score sits on the same side of a threshold in every report. */
function roundN(value: number, digits: number): number {
  const factor = 10 ** digits;
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  if (Math.abs(diff - 0.5) < 1e-9) return (floor % 2 === 0 ? floor : floor + 1) / factor;
  return Math.round(scaled) / factor;
}

export type ProposalStat = {
  repo: string;
  requested: number;
  created: number;
  /** Refused by the gate, by the prefix of the reason: `evidence`, `duplicate`, `max_open`. */
  refused: Record<string, number>;
  accepted: number;
  done: number;
  cancelled: number;
  medianSeconds: number | null;
};

/** `patrol stats --proposals`: the requests, what became a card, and what the gate refused. */
export async function proposalStats(store: Store, repo: string | null = null): Promise<ProposalStat[]> {
  const where = repo == null ? "" : " WHERE repo = ?";
  const runs = (await store.q.all(
    `SELECT repo, state, card_id, reason, created_at, updated_at FROM improve_runs${where}`,
    ...(repo == null ? [] : [repo]),
  )) as {
    repo: string;
    state: string;
    card_id: string | null;
    reason: string | null;
    created_at: number;
    updated_at: number;
  }[];
  const cards = (await store.q.all(
    `SELECT repo, state, accepted_stage FROM cards WHERE origin = 'proposal'${repo == null ? "" : " AND repo = ?"}`,
    ...(repo == null ? [] : [repo]),
  )) as { repo: string; state: string; accepted_stage: string }[];
  const repos = [...new Set([...runs.map((run) => run.repo), ...cards.map((card) => card.repo)])].sort();
  return repos.map((name) => {
    const mine = runs.filter((run) => run.repo === name);
    const theirs = cards.filter((card) => card.repo === name);
    const refused: Record<string, number> = {};
    const seconds: number[] = [];
    for (const run of mine) {
      if (run.state === "done" || run.state === "failed") seconds.push(Math.max(0, run.updated_at - run.created_at));
      if (run.state !== "done" || run.card_id != null || !run.reason) continue;
      const reason = run.reason;
      const prefix = /^\d+ proposals/.test(reason)
        ? "max_open"
        : reason.startsWith("evidence ")
          ? "evidence"
          : reason.startsWith("duplicate ")
            ? "duplicate"
            : "other";
      refused[prefix] = (refused[prefix] ?? 0) + 1;
    }
    seconds.sort((a, b) => a - b);
    const middle = Math.floor(seconds.length / 2);
    const median =
      seconds.length === 0
        ? null
        : seconds.length % 2 === 1
          ? (seconds[middle] as number)
          : Math.round(((seconds[middle - 1] as number) + (seconds[middle] as number)) / 2);
    return {
      repo: name,
      requested: mine.length,
      created: theirs.length,
      refused,
      accepted: theirs.filter((card) => card.accepted_stage !== "Backlog").length,
      done: theirs.filter((card) => card.state === "done").length,
      cancelled: theirs.filter((card) => card.state === "cancelled").length,
      medianSeconds: median,
    };
  });
}
