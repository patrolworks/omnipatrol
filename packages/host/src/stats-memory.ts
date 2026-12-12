/** Does memory help? The attempts where one slot had it and another, of the same agent, did not. */

import { type Phase, producerOf, reviewerOf } from "@omnipatrol/kernel";
import type { Execution } from "./store/rows.ts";
import type { Store } from "./store/store.ts";

export type MemoryRow = {
  repo: string;
  /** A phase, or `excluded` for the attempts whose memory was empty or unavailable. */
  phase: string;
  pairs: number;
  eligible_first_attempt_memory: number | null;
  eligible_first_attempt_control: number | null;
  delta_pp: number | null;
  mean_score_memory: number | null;
  mean_score_control: number | null;
  ci_pass_memory: number | null;
  ci_pass_control: number | null;
};

type Side = { eligible: number; scores: number[]; ci: number };
type Cell = { pairs: number; memory: Side; control: Side };

const side = (): Side => ({ eligible: 0, scores: [], ci: 0 });
const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
const rate = (count: number, total: number) => (total === 0 ? null : round(count / total));
const mean = (values: number[]) =>
  values.length === 0 ? null : round(values.reduce((sum, value) => sum + value, 0) / values.length);

const agentKey = (execution: Execution) => `${execution.harness}\0${execution.model}\0${execution.effort ?? ""}`;

/**
 * A pair is a first attempt in which one slot received a non-empty `memory` and another did not, with the same
 * harness, model and effort. An attempt whose memory was empty or unavailable is never paired: it is only counted.
 * Each row belongs to one repository and one phase.
 */
export async function memoryReport(
  store: Store,
  filter: { repo?: string | null; since?: number } = {},
): Promise<MemoryRow[]> {
  const cards = new Map((await store.cards()).map((card) => [card.card_id, card]));
  const cells = new Map<string, Cell>();
  const excluded = new Map<string, number>();
  for (const selection of await store.selections(filter.since ?? 0)) {
    const card = cards.get(selection.card_id);
    if (!card || selection.attempt !== 1 || (filter.repo && card.repo !== filter.repo)) continue;
    const phase = selection.phase as Phase;
    const pinned = (await store.q.get(
      "SELECT outcome FROM step_contexts WHERE card_id = ? AND generation = ? AND stage = ? AND attempt = 1 AND kind = 'memory'",
      selection.card_id,
      selection.generation,
      producerOf(phase),
    )) as { outcome: string } | null;
    if (pinned && pinned.outcome !== "ready") {
      excluded.set(card.repo, (excluded.get(card.repo) ?? 0) + 1);
      continue;
    }
    const executions = (await store.executions(selection.card_id)).filter(
      (execution) =>
        execution.generation === selection.generation &&
        execution.stage === producerOf(phase) &&
        execution.attempt === 1 &&
        execution.state === "accepted" &&
        execution.result_status === "succeeded",
    );
    const withMemory = new Map<string, Execution[]>();
    const without = new Map<string, Execution[]>();
    for (const execution of executions) {
      const target = execution.inputs.some((input) => input.kind === "memory") ? withMemory : without;
      target.set(agentKey(execution), [...(target.get(agentKey(execution)) ?? []), execution]);
    }
    for (const [key, remembered] of withMemory) {
      const controls = without.get(key) ?? [];
      const cellKey = `${card.repo}\0${phase}`;
      for (const [index, execution] of remembered.entries()) {
        const control = controls[index];
        if (!control) break;
        const cell = cells.get(cellKey) ?? { pairs: 0, memory: side(), control: side() };
        cells.set(cellKey, cell);
        cell.pairs += 1;
        for (const [target, member] of [
          [cell.memory, execution],
          [cell.control, control],
        ] as const) {
          target.eligible += selection.eligible[member.slot] ? 1 : 0;
          target.ci += member.checks_state === "success" ? 1 : 0;
          const review = (await store.executions(selection.card_id)).find(
            (item) =>
              item.generation === selection.generation &&
              item.stage === reviewerOf(phase) &&
              item.slot === member.slot &&
              item.attempt === 1,
          );
          for (const score of review ? await store.scores(review.execution_id) : []) target.scores.push(score.score);
        }
      }
    }
  }
  const rows: MemoryRow[] = [...cells.entries()].map(([key, cell]) => {
    const [repo = "", phase = ""] = key.split("\0");
    const memory = rate(cell.memory.eligible, cell.pairs);
    const control = rate(cell.control.eligible, cell.pairs);
    return {
      repo,
      phase,
      pairs: cell.pairs,
      eligible_first_attempt_memory: memory,
      eligible_first_attempt_control: control,
      delta_pp: memory == null || control == null ? null : round((memory - control) * 100, 1),
      mean_score_memory: mean(cell.memory.scores),
      mean_score_control: mean(cell.control.scores),
      ci_pass_memory: rate(cell.memory.ci, cell.pairs),
      ci_pass_control: rate(cell.control.ci, cell.pairs),
    };
  });
  for (const [repo, count] of excluded)
    rows.push({
      repo,
      phase: "excluded",
      pairs: count,
      eligible_first_attempt_memory: null,
      eligible_first_attempt_control: null,
      delta_pp: null,
      mean_score_memory: null,
      mean_score_control: null,
      ci_pass_memory: null,
      ci_pass_control: null,
    });
  return rows.sort((a, b) => a.repo.localeCompare(b.repo) || a.phase.localeCompare(b.phase));
}
