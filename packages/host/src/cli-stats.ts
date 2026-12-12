/** The `patrol stats` reports and how they print. */

import { type Config, ConfigError } from "@omnipatrol/config";
import { group, PHASES, type Phase } from "@omnipatrol/kernel";
import { type Args, io } from "./cli.ts";
import { minuteStamp } from "./cli-board.ts";
import { checkPersonas } from "./plugin/index.ts";
import { issueStats, proposalStats, stats } from "./stats.ts";
import { memoryReport } from "./stats-memory.ts";
import { skillStats } from "./stats-skills.ts";
import type { Store } from "./store/store.ts";

/** `patrol stats --memory`: attempts with and without memory, by repository and phase. */
export async function memory(store: Store, args: Args): Promise<number> {
  const rows = await memoryReport(store, { repo: args.repo, since: sinceEpoch(args.since) });
  if (args.json) {
    io.out(JSON.stringify(rows, null, 1));
    return 0;
  }
  const show = (value: number | string | null) => (value == null ? "-" : String(value));
  io.out(
    "repo\tphase\tpairs\teligible_first_attempt_memory\teligible_first_attempt_control\tdelta_pp\tmean_score_memory\tmean_score_control\tci_pass_memory\tci_pass_control",
  );
  for (const row of rows)
    io.out(
      [
        row.repo,
        row.phase,
        row.pairs,
        row.eligible_first_attempt_memory,
        row.eligible_first_attempt_control,
        row.delta_pp,
        row.mean_score_memory,
        row.mean_score_control,
        row.ci_pass_memory,
        row.ci_pass_control,
      ]
        .map(show)
        .join("\t"),
    );
  return 0;
}

/** `patrol stats --skills`: per persona and skill, how often the agents read it, and among the winners. */
export async function skills(store: Store, config: Config, args: Args): Promise<number> {
  const bundles = new Map(
    checkPersonas(config).personas.map((persona) => [
      persona.id,
      persona.skills.map((skill) => `${skill.plugin}:${skill.name}`),
    ]),
  );
  const rows = await skillStats(store, bundles, {
    repo: args.repo,
    phase: phaseArg(args.stage),
    since: sinceEpoch(args.since),
  });
  if (args.json) {
    io.out(JSON.stringify(rows, null, 1));
    return 0;
  }
  for (const row of rows)
    io.out(
      `${row.persona.padEnd(34)} ${row.skill.padEnd(40)} used ${row.used}/${row.executions}  winners ${row.winners_used}/${row.winners}`,
    );
  return 0;
}

export async function issues(store: Store, since: string | null, asJson: boolean): Promise<number> {
  const rows = await issueStats(store, sinceEpoch(since));
  if (asJson) {
    io.out(JSON.stringify(rows, null, 1));
    return 0;
  }
  for (const row of rows) {
    const attempts = Object.entries(row.attempts)
      .map(([phase, count]) => `${phase} ${count}`)
      .join(" ");
    const lead = row.lead_seconds == null ? "-" : `${row.lead_seconds}s`;
    const problemsText =
      Object.entries(row.problems)
        .map(([kind, count]) => `${kind} ${count}`)
        .join(", ") || "none";
    io.out(
      `${row.card_id.padEnd(6)} ${row.issue.padEnd(28)} ${row.state.padEnd(17)} rounds ${attempts}  no-winner ${row.no_winner_rounds}  red PR ${row.pr_ci_failures}  red candidates ${row.candidate_ci_failures}  turns ${row.turns} (${row.failed_turns} failed)  tokens ${row.tokens}  cost ${row.cost_usd}  lead ${lead}  | problems ${problemsText}`,
    );
  }
  return 0;
}

export async function problems(store: Store, since: string | null, asJson: boolean): Promise<number> {
  const groups = group(await store.problems(sinceEpoch(since)));
  if (asJson) {
    io.out(JSON.stringify(groups, null, 1));
    return 0;
  }
  for (const item of groups) {
    io.out(
      `${item.count}× ${item.kind.padEnd(10)} last ${minuteStamp(item.last)}  issues ${item.issues.join(", ")}  | ${item.example}`,
    );
  }
  return 0;
}

export async function scoreboard(
  store: Store,
  stage: string | null,
  since: string | null,
  rubric: string | null,
  asJson: boolean,
): Promise<number> {
  const rows = await stats(store, phaseArg(stage), sinceEpoch(since), rubric);
  if (asJson) {
    io.out(JSON.stringify(rows, null, 1));
    return 0;
  }
  for (const row of rows) {
    const categories = Object.entries(row.categories)
      .map(([name, value]) => `${name} ${value.mean}`)
      .join(", ");
    io.out(
      `${row.phase.padEnd(5)} ${row.config.padEnd(52)} runs ${String(row.runs).padStart(3)}  win ${row.win_rate}  eligible ${row.eligible_rate}  latency ${row.mean_latency_seconds}s (p90 ${row.p90_latency_seconds}s)  tokens ${row.mean_tokens}  | ${categories}`,
    );
  }
  return 0;
}

export function sinceEpoch(since: string | null): number {
  if (!since) return 0;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since);
  if (match) return Math.floor(new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime() / 1000);
  return Math.floor(new Date(since).getTime() / 1000);
}

export function phaseArg(stage: string | null): Phase | null {
  if (!stage) return null;
  const name = `${stage.charAt(0).toUpperCase()}${stage.slice(1)}`;
  if (!(PHASES as readonly string[]).includes(name)) throw new ConfigError(`unknown stage ${stage}`);
  return name as Phase;
}

export async function proposals(store: Store, repo: string | null, asJson: boolean): Promise<number> {
  const rows = await proposalStats(store, repo);
  if (asJson) {
    io.out(JSON.stringify(rows, null, 1));
    return 0;
  }
  for (const row of rows) {
    const refused =
      Object.entries(row.refused)
        .map(([reason, count]) => `${reason} ${count}`)
        .join(", ") || "none";
    const median = row.medianSeconds == null ? "-" : `${row.medianSeconds}s`;
    io.out(
      `${row.repo.padEnd(28)} requests ${row.requested}  created ${row.created}  refused ${refused}  accepted ${row.accepted}  done ${row.done}  cancelled ${row.cancelled}  median ${median}`,
    );
  }
  return 0;
}
