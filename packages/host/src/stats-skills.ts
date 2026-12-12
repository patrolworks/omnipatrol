/** Which skills of a persona's bundle the agents said they read, and whether the winners read them. */

import { type Phase, phaseOf } from "@omnipatrol/kernel";
import type { Store } from "./store/store.ts";

export type SkillStat = {
  persona: string;
  skill: string;
  /** Accepted executions of the persona that used the skill. */
  used: number;
  /** Accepted executions of the persona. */
  executions: number;
  /** Winning candidates of the persona that used the skill. */
  winners_used: number;
  /** Winning candidates of the persona. */
  winners: number;
};

/** `bundles` maps each persona id to the full names of its skills, so a skill nobody used shows with 0. */
export async function skillStats(
  store: Store,
  bundles: ReadonlyMap<string, readonly string[]>,
  filter: { repo?: string | null; phase?: Phase | null; since?: number } = {},
): Promise<SkillStat[]> {
  const rows = new Map<string, SkillStat>();
  const row = (persona: string, skill: string): SkillStat => {
    const key = `${persona}\0${skill}`;
    const found = rows.get(key) ?? { persona, skill, used: 0, executions: 0, winners_used: 0, winners: 0 };
    rows.set(key, found);
    return found;
  };
  const cards = new Map((await store.cards()).map((card) => [card.card_id, card]));
  const winners = new Set<string>();
  for (const selection of await store.selections(filter.since ?? 0)) {
    if (!selection.winner_slot) continue;
    for (const execution of await store.executions(selection.card_id)) {
      if (
        execution.generation === selection.generation &&
        execution.attempt === selection.attempt &&
        execution.slot === selection.winner_slot &&
        phaseOf(execution.stage) === selection.phase
      )
        winners.add(execution.execution_id);
    }
  }
  for (const card of cards.values()) {
    if (filter.repo && card.repo !== filter.repo) continue;
    for (const execution of await store.executions(card.card_id)) {
      if (execution.state !== "accepted" || !execution.profile) continue;
      if (filter.phase && phaseOf(execution.stage) !== filter.phase) continue;
      if (execution.created_at < (filter.since ?? 0)) continue;
      const persona = execution.profile;
      const winner = winners.has(execution.execution_id);
      const skills = new Set([...(bundles.get(persona) ?? []), ...execution.skills_used]);
      for (const skill of skills) {
        const stat = row(persona, skill);
        const used = execution.skills_used.includes(skill);
        stat.executions += 1;
        if (used) stat.used += 1;
        if (winner) {
          stat.winners += 1;
          if (used) stat.winners_used += 1;
        }
      }
    }
  }
  return [...rows.values()].sort((a, b) => (a.persona + a.skill < b.persona + b.skill ? -1 : 1));
}
