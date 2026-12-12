/** `patrol show <P-n> [--json]`: one card's persisted life, read beside a running bridge without touching it. */

import type { Config } from "@omnipatrol/config";
import { io } from "./cli.ts";
import { Store } from "./store/store.ts";
import { cardView } from "./view/card.ts";
import type { CardView } from "./view/types.ts";

function totalText(total: number | null): string {
  return total == null ? "-" : String(total).replace(".", ",");
}

const CONTROL_MAX = 0x1f;
const DELETE = 0x7f;
const C1_MAX = 0x9f;

function isControl(code: number): boolean {
  const c0 = code <= CONTROL_MAX;
  const c1 = code >= DELETE && code <= C1_MAX;
  const bidi =
    (code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
  return c0 || c1 || bidi;
}

/** Persisted text is untrusted: control characters become spaces instead of reaching the terminal. */
function terminalText(text: string): string {
  let safe = "";
  for (const char of text) safe += isControl(char.codePointAt(0) ?? 0) ? " " : char;
  return safe;
}

/** The text lines of a card view: each stage, only its last round, and the recorded verdict. */
export function showLines(view: CardView): string[] {
  const summary = view.summary;
  const lines = [
    `${terminalText(summary.card)}  ${terminalText(summary.repo)}${summary.issue == null ? "" : `#${summary.issue}`}  ${terminalText(summary.stage)}  ${terminalText(summary.state)}  ${terminalText(summary.title)}`.trimEnd(),
  ];
  if (summary.native?.sync === "pending") lines.push("sync pending");
  if (summary.native?.url) lines.push(terminalText(summary.native.url));
  if (view.pr?.branch) lines.push(`Branch de entrega: ${terminalText(view.pr.branch)}`);
  for (const stage of view.stages) {
    if (stage.rounds.length === 0) {
      lines.push(`${terminalText(stage.phase)}: no executions`);
      continue;
    }
    const round = stage.rounds[stage.rounds.length - 1];
    if (!round) continue;
    lines.push(`${terminalText(stage.phase)} (generation ${round.generation}, round ${round.attempt}):`);
    for (const candidate of round.candidates) {
      const mark = candidate.winner ? "  ✓" : "";
      lines.push(
        `  ${terminalText(candidate.slot)}  ${terminalText(candidate.run.harness)}  ${terminalText(candidate.run.model)}  ${totalText(candidate.total)}${mark}`,
      );
    }
    lines.push(`  ${terminalText(round.verdict.text)}`);
    if (round.invalidated !== null) lines.push(`  (decision voided: ${terminalText(round.invalidated)})`);
  }
  return lines;
}

/** Opens the selected state's database for reading only; no migration, no lock, no integration. */
export async function show(config: Config, cardId: string, json: boolean): Promise<number> {
  let store: Store;
  try {
    if (!config.databaseUrl) throw new Error("PATROL_OMNIPATROL_DATABASE_URL is not in the environment");
    store = await Store.openReadonly(config.databaseUrl);
  } catch (exc) {
    io.err(exc instanceof Error ? exc.message : String(exc));
    return 1;
  }
  try {
    const view = await cardView(store, cardId);
    if (!view) {
      io.err(`${cardId}: no such card`);
      return 1;
    }
    if (json) {
      io.out(JSON.stringify(view, null, 1));
      return 0;
    }
    for (const line of showLines(view)) io.out(line);
    return 0;
  } finally {
    await store.close();
  }
}
