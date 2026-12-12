/** Commands about cards. They read the database or leave a request; only the bridge changes a card. */
import { readFileSync } from "node:fs";
import { type CommandKind, type Phase, validateCommand } from "@omnipatrol/kernel";
import { COLUMNS } from "./forge/github/errors.ts";
import type { Store } from "./store/store.ts";

const RECENT = 10;

export type RequestKind = Exclude<CommandKind, "retry">;

/** What the person at the terminal got wrong. Printed as it is, with exit code 2. */
export class UsageError extends Error {}

/** The commands that leave a request and are not `add`, `start`, `stop`, `approve` or `deploy`. */
export const CARD_COMMANDS = ["revise", "allow-path", "restart", "review", "fix"] as const;

/** The argument of `revise` (the text file), `allow-path` (the glob) and `restart` (the stage). Null for the others. */
export function requestArgument(cmd: string, value: string, textFile: string): string | null {
  if (cmd === "revise") {
    if (!textFile) throw new UsageError("usage: patrol revise <card> --text-file <path>");
    try {
      return readFileSync(textFile, "utf8").trim();
    } catch {
      throw new UsageError(`cannot read ${textFile}`);
    }
  }
  // `fix` may carry a text of its own.
  if (cmd === "fix" && textFile) {
    try {
      return readFileSync(textFile, "utf8").trim() || null;
    } catch {
      throw new UsageError(`cannot read ${textFile}`);
    }
  }
  if (cmd === "allow-path" || cmd === "restart") return value || null;
  return null;
}

/** The cards by column, and what was last asked. */
export async function boardLines(store: Store): Promise<string[]> {
  // In the order their keys were given: shorter first, then by text.
  const cards = (await store.cards()).sort(
    (a, b) => a.card_id.length - b.card_id.length || a.card_id.localeCompare(b.card_id),
  );
  const lines = COLUMNS.flatMap((column) => {
    const here = cards.filter((card) => card.accepted_stage === column);
    return [
      column,
      ...here.map(
        (card) =>
          `  ${card.card_id}  ${card.issue_source === "forge" ? `${card.repo}#${card.issue_number}` : card.repo}  ${card.state}  ${card.title}`,
      ),
    ];
  });
  const requests = await store.recentRequests(RECENT);
  if (requests.length === 0) return lines;
  return [
    ...lines,
    "requests",
    ...requests.map((r) => {
      const target = r.issue_number < 0 ? `P-${-r.issue_number}` : `${r.repo}#${r.issue_number}`;
      return `  #${r.id} ${r.kind} ${target}: ${r.handled_at == null ? "waiting" : r.outcome}`;
    }),
  ];
}

/** Leave a request for the bridge; the line to print. Throws on a name that is not an issue. */
export async function ask(
  store: Store,
  kind: RequestKind,
  name: string,
  argument: string | null = null,
  mode: "read" | "full" = "full",
): Promise<string> {
  // In read mode (no GitHub App) cards are off: refuse before anything is recorded.
  if (mode === "read") throw new UsageError("cards need a GitHub App");
  const card = kind === "add" ? null : await store.getCard(name);
  const issue = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(name);
  if (!issue && !card) throw new UsageError(`${kind} needs an issue as owner/repo#number or a known card ID`);
  const problem = kind === "approve" ? null : validateCommand({ kind, arg: argument });
  if (problem) throw new UsageError(`${kind}: ${problem}`);
  const at = card ?? { repo: issue?.[1] ?? "", issue_number: Number(issue?.[2]) };
  const winner =
    kind === "approve" && card?.state === "awaiting_approval"
      ? await store.winner(card.card_id, card.accepted_stage as Phase)
      : null;
  if (kind === "approve" && !winner) return `${name} has no selection awaiting approval`;
  const id = await store.addRequest(
    { kind, repo: at.repo, issue_number: at.issue_number },
    winner?.selection_id ?? argument,
  );
  return `request ${id} recorded; the bridge applies it on its next turn (see patrol board)`;
}

/** A card named by its key or by its issue, `owner/repo#n`. */
export async function keyOf(store: Store, name: string): Promise<string> {
  const issue = /^([^#]+)#(\d+)$/.exec(name);
  return (issue && (await store.cardByIssue(issue[1] as string, Number(issue[2])))?.card_id) || name;
}

export function minuteStamp(epoch: number): string {
  const date = new Date(epoch * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
