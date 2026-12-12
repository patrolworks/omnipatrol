/** The recorded decision of a stage, turned into the sentence the console shows. Pure: no rubric, no tie margin. */

import type { SelectionRow } from "../store/rows.ts";
import type { Verdict } from "./types.ts";

const CRITERIA: Record<string, string> = {
  "fewer major findings": "for having fewer major findings",
  "higher score in the heaviest categories": "for the higher score in the heaviest categories",
  "fewer tokens": "for spending fewer tokens",
  "lower latency": "for being faster",
  "smaller output": "for delivering less text",
  "earlier slot": "for the candidate order",
};

const TOTAL_BELOW = /^total below (\d+(?:\.\d+)?)$/;

const number = (value: number): string => String(value);

/** `A and B`, or `A, B and C`, always alphabetical and without touching the caller's array. */
function letters(slots: readonly string[]): string {
  const sorted = [...slots].sort();
  if (sorted.length <= 1) return sorted[0] ?? "";
  return `${sorted.slice(0, -1).join(", ")} and ${sorted.at(-1)}`;
}

function criterion(text: string): string {
  return CRITERIA[text] ?? text;
}

function reasonText(text: string): string {
  if (text.startsWith("below the floor in ")) return `below the minimum in ${text.slice("below the floor in ".length)}`;
  const total = TOTAL_BELOW.exec(text);
  if (total) return `total below ${number(Number(total[1]))}`;
  if (text === "blocking finding") return "blocking finding";
  if (text.startsWith("not reviewed")) return "without review";
  return text;
}

function eliminated(selection: SelectionRow, slots: readonly string[]): string {
  return slots
    .filter((slot) => selection.eligible[slot] !== true)
    .sort()
    .map((slot) =>
      Object.hasOwn(selection.eligible, slot)
        ? ` ${slot} was eliminated before the comparison (${reasonText(selection.reasons[slot] ?? "")}).`
        : ` ${slot} did not deliver.`,
    )
    .join("");
}

export function verdictOf(selection: SelectionRow | null, slots: readonly string[], reason: string): Verdict {
  if (!selection) {
    return {
      kind: "pending",
      winner: null,
      text: reason === "" ? "No decision yet." : `No decision yet. ${reason}`,
    };
  }

  const suffix = eliminated(selection, slots);
  const winner = selection.winner_slot;
  if (winner == null) {
    return { kind: "none", winner: null, text: `No eligible candidate.${suffix}` };
  }

  const eligible = slots.filter((slot) => selection.eligible[slot] === true).sort();
  const total = selection.totals[winner] ?? 0;
  if (eligible.length <= 1) {
    return { kind: "only", winner, text: `${winner} was the only eligible candidate.${suffix}` };
  }

  if (selection.tiebreak == null) {
    const others = eligible.filter((slot) => slot !== winner).map((slot) => selection.totals[slot] ?? 0);
    const highest = Math.max(...others);
    return {
      kind: "highest",
      winner,
      text: `${winner} won by the highest score: ${number(total)} against ${number(highest)}.${suffix}`,
    };
  }

  const chosen = criterion(selection.tiebreak);
  if (eligible.every((slot) => (selection.totals[slot] ?? 0) === total)) {
    return {
      kind: "tiebreak",
      winner,
      text: `Tie at ${number(total)} between ${letters(eligible)}. ${winner} was chosen ${chosen}, not for a higher score.${suffix}`,
    };
  }

  const notes = eligible.map((slot) => `${slot} ${number(selection.totals[slot] ?? 0)}`).join(", ");
  return {
    kind: "tiebreak",
    winner,
    text: `Tie-break: ${winner} was chosen ${chosen}. Eligible scores: ${notes}.${suffix}`,
  };
}
