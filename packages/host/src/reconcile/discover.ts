/**
 * What is asked on an issue nothing else is reading: `/start` where there is no card yet, and `/deploy` where the card
 * is already in Done.
 */

import { parseCommand } from "@omnipatrol/kernel";
import { improveComment } from "../improve/trigger.ts";
import { fixFromPullRequest } from "../review/fix.ts";
import { requestPullReviews } from "../review/pull-reviews.ts";
import { pendingNative } from "../store/native-issues.ts";
import type { Card } from "../store/rows.ts";
import { createCard, OVERLAP_SECONDS, start } from "./board.ts";
import { authorized } from "./commands.ts";
import { type Bridge, commentSource, isoUtc } from "./context.ts";
import { deployId, requestDeploy } from "./deploy.ts";

const NO_CARD = "<!-- patrol:no-card -->";

export async function discover(bridge: Bridge, repo: string): Promise<void> {
  const now = bridge.store.now();
  let since = await bridge.store.commentMark(repo);
  if (since === null) {
    // The first look: what was written before is history, not a request.
    since = now - OVERLAP_SECONDS;
    await bridge.store.setCommentMark(repo, since);
  }
  for (const number of await bridge.issues.commentedSince(repo, isoUtc(since))) {
    const card = await bridge.store.cardByIssue(repo, number);
    if (!card) {
      await asked(bridge, repo, number, since);
      await pullAsked(bridge, repo, number, since);
    } else if (card.state === "done") await deployAsked(bridge, card, since);
  }
  // Only now: a failure above leaves the mark where it was, and the comment is read again.
  await bridge.store.setCommentMark(repo, now - OVERLAP_SECONDS);
}

async function asked(bridge: Bridge, repo: string, number: number, since: number): Promise<void> {
  const source = commentSource(bridge, repo);
  for (const comment of await bridge.issues.listComments(repo, number)) {
    const command = parseCommand(comment.body);
    if (comment.updated_at < since || command?.kind !== "start") continue;
    const id = String(comment.id);
    if (await bridge.store.seenEvent(source, id)) continue;
    if (!(await authorized(bridge, repo, comment))) {
      await bridge.store.markEvent(source, id, "", "start", "unauthorized");
      continue;
    }
    const workflow = command.arg ?? bridge.config.defaultWorkflow;
    if (!Object.hasOwn(bridge.config.workflows, workflow)) {
      await bridge.store.markEvent(source, id, "", "start", `refused: unknown workflow ${workflow}`);
      continue;
    }
    const issue = await bridge.issues.get(repo, number);
    if (!issue?.open) {
      await bridge.store.markEvent(source, id, "", "start", "ignored");
      continue;
    }
    if (await pendingNative(bridge.store, repo, issue.body)) return;
    // What was written after it counts, however long ago.
    const card = await createCard(bridge, { repo, issue_number: number }, issue, null, comment.created_at);
    await start(bridge, card, issue, "Backlog", workflow);
    await bridge.store.markEvent(source, id, card.card_id, "start", "started");
    return;
  }
}

async function deployAsked(bridge: Bridge, card: Card, since: number): Promise<void> {
  const source = commentSource(bridge, card.repo);
  for (const comment of await bridge.issues.listComments(card.repo, card.issue_number)) {
    const command = parseCommand(comment.body);
    const id = String(comment.id);
    if (comment.updated_at < since || command?.kind !== "deploy" || (await bridge.store.seenEvent(source, id)))
      continue;
    let outcome = "unauthorized";
    if (await authorized(bridge, card.repo, comment))
      outcome = await requestDeploy(bridge, card, {
        id: deployId(card.card_id, id),
        confirm: command.arg === "confirm",
        by: comment.author,
      });
    await bridge.store.markEvent(source, id, card.card_id, "deploy", outcome);
  }
}

/**
 * `/review` and `/fix` live on the pull request: read there, mapped back to the card it belongs to. A comment on the
 * pull request of no card is answered and changes nothing.
 */
async function pullAsked(bridge: Bridge, repo: string, number: number, since: number): Promise<void> {
  if (bridge.config.backend(repo).kind === "local") return;
  let open = false;
  try {
    const pr = await bridge.code.getPr(repo, number);
    open = pr.state === "open" && !pr.merged;
  } catch {
    // Not a pull request (or gone): a card-issue comment is handled by `commands`.
    return;
  }
  if (!open) return;
  const card = await bridge.store.cardByPr(repo, number);
  const source = commentSource(bridge, repo);
  for (const comment of await bridge.issues.listComments(repo, number)) {
    const command = parseCommand(comment.body);
    const id = String(comment.id);
    if (
      comment.updated_at < since ||
      (command?.kind !== "fix" && command?.kind !== "review" && command?.kind !== "improve")
    )
      continue;
    if (await bridge.store.seenEvent(source, id)) continue;
    if (!(await authorized(bridge, repo, comment))) {
      await bridge.store.markEvent(source, id, card?.card_id ?? "", command.kind, "unauthorized");
      continue;
    }
    if (!card) {
      await bridge.issues.upsertComment(
        repo,
        number,
        NO_CARD,
        `${NO_CARD}\nThis pull request does not belong to a Patrol card.`,
      );
      await bridge.store.markEvent(source, id, "", command.kind, "ignored");
      continue;
    }
    const outcome =
      command.kind === "improve"
        ? await improveComment(bridge, repo, number, comment)
        : command.kind === "review"
          ? await requestPullReviews(bridge, card)
          : await fixFromPullRequest(bridge, card, command.arg);
    await bridge.store.markEvent(source, id, card.card_id, command.kind, outcome);
  }
}
