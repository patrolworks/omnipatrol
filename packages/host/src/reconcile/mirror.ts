/** The board is the database. The mirror shows each card's column, and a move made there is a request. */

import { githubRepositories } from "../forge/open.ts";
import type { MirrorItem } from "../forge/ports.ts";
import { issueRef } from "../forge/ports.ts";
import { nativeIssue, pendingNative } from "../store/native-issues.ts";
import { type Card, OFF_MIRROR } from "../store/rows.ts";
import { cancel, createCard, start } from "./board.ts";
import { type Bridge, cardFields, guard, work } from "./context.ts";
import { decisionOp, statusOp } from "./outbox.ts";

export async function reconcileMirror(
  bridge: Bridge,
  items: readonly MirrorItem[],
  errors: string[],
  waiting: ReadonlySet<string>,
): Promise<void> {
  for (const item of items) {
    const known = await bridge.store.cardByIssue(item.repo, item.issue_number);
    if (known && waiting.has(known.card_id)) continue;
    await guard(issueRef(item), errors, () => follow(bridge, item), bridge.log);
  }
  const listed = new Set(items.map((item) => item.item_id));
  for (const card of await bridge.store.cards()) {
    if (card.state === "done" || waiting.has(card.card_id) || (await bridge.store.hasPending(card.card_id, "status")))
      continue;
    if (!githubRepositories(bridge.config).includes(card.repo)) continue;
    if (card.issue_source === "native" && (await nativeIssue(bridge.store, card.card_id))?.remote_number == null)
      continue;
    // Never shown: show it. Taken off: leave it off until its column changes.
    if (card.mirror_item_id === null) await bridge.store.enqueue([statusOp(card, "", card.accepted_stage)]);
    else if (card.mirror_item_id !== OFF_MIRROR && !listed.has(card.mirror_item_id)) {
      bridge.log.info("mirror.item_removed", cardFields(card));
      await bridge.store.upsertCard({ ...card, mirror_item_id: OFF_MIRROR });
    }
  }
}

/** The columns where an issue put on the mirror becomes a card. */
const WORKING = ["Backlog", "Spec", "Plan", "Build"];

/** One item against its card. */
async function follow(bridge: Bridge, item: MirrorItem): Promise<void> {
  let card = (await bridge.store.cardByIssue(item.repo, item.issue_number)) ?? (await adopt(bridge, item));
  if (!card) return;
  if (card.mirror_item_id !== item.item_id) {
    card = { ...card, mirror_item_id: item.item_id };
    await bridge.store.upsertCard(card);
  }
  // With a change still on its way there, the column only lags behind.
  if (await bridge.store.hasPending(card.card_id, "status")) return;
  // The issue of a delivered card is closed: it rests in Done, and no other column moves it.
  if (card.state === "done") {
    if (item.column === "Done" && card.accepted_stage !== "Done")
      await bridge.store.upsertCard({ ...card, accepted_stage: "Done" });
  } else if (item.open) await move(bridge, card, item.column);
}

/** An issue put on the mirror in a working column becomes a card. */
async function adopt(bridge: Bridge, item: MirrorItem): Promise<Card | null> {
  if (!item.open || item.column === null || !WORKING.includes(item.column)) return null;
  const issue = await bridge.issues.get(item.repo, item.issue_number);
  if (!issue?.open || (await pendingNative(bridge.store, item.repo, issue.body))) return null;
  return createCard(bridge, item, issue, item.item_id);
}

async function move(bridge: Bridge, card: Card, column: string | null): Promise<void> {
  if (card.state === "discarded") return;
  if (column === card.accepted_stage) return;
  if (column === null) {
    await bridge.store.enqueue([statusOp(card, "", card.accepted_stage)]);
    return;
  }
  const resting = card.state === "idle" || card.state === "cancelled";
  if (column === "Backlog") {
    if (!resting) await cancel(bridge, card, "the card was moved back to Backlog", "Backlog");
    else await bridge.store.upsertCard({ ...card, accepted_stage: "Backlog" });
    return;
  }
  if (column === "Spec" && card.accepted_stage === "Backlog") {
    const issue = await bridge.issues.get(card.repo, card.issue_number);
    if (issue) await start(bridge, await work(bridge, card.card_id), issue, column);
    return;
  }
  await bridge.store.enqueue([
    statusOp(card, column, card.accepted_stage),
    decisionOp(
      card,
      "intervention",
      `Moving the card to ${column} does not skip phases or approve work; restored to ${card.accepted_stage}. Use an operator command instead.`,
    ),
  ]);
}
