/** `/fix`: everything people and review providers said about the pull request since the last build, for the Build winner. */

import type { Comment } from "@omnipatrol/kernel";
import { identityNames, redactIdentity } from "../plugin/index.ts";
import { authorized } from "../reconcile/commands.ts";
import { type Bridge, workflowOf } from "../reconcile/context.ts";
import { reopen, reset } from "../reconcile/operator.ts";
import { decisionOp } from "../reconcile/outbox.ts";
import type { Card } from "../store/rows.ts";
import { redact } from "../tracepatrol/redact.ts";
import { currentFindings } from "./pull-reviews.ts";

export type FixItem = { source: "operator" | "reviewer" | string; location: string | null; text: string; at: number };

const LIMIT = 16 * 1024;
const HEADER =
  "Review comments on the pull request. Address each one in the current change; if you disagree with one, say why in your summary.";

function asComment(id: number, author: string, body: string, at: number): Comment {
  return { id, author, author_is_bot: false, body, created_at: at, updated_at: at };
}

const isCommand = (body: string) => body.trimStart().startsWith("/");

/** In this order: the text of `/fix`, the findings of the providers, then the comments written on the pull request. */
export async function fixFeedback(bridge: Bridge, card: Card, extra: string | null): Promise<FixItem[]> {
  const now = bridge.store.now();
  const items: FixItem[] = [];
  const text = extra?.trim();
  if (text) items.push({ source: "operator", location: null, text, at: now });
  for (const finding of await currentFindings(bridge, card))
    items.push({ source: finding.provider, location: finding.location, text: finding.summary, at: now });
  if (card.pr_number == null || card.pr_number <= 0) return items;

  const since = card.fix_since;
  const bots = new Set([bridge.config.codexReview.bot_login.toLowerCase()]);
  const keep = async (id: number, author: string, body: string, at: number): Promise<boolean> =>
    at > since &&
    body.trim().length > 0 &&
    !isCommand(body) &&
    !bots.has(author.toLowerCase()) &&
    (await authorized(bridge, card.repo, asComment(id, author, body, at)));

  const written: FixItem[] = [];
  for (const note of await bridge.code.listReviewComments(card.repo, card.pr_number))
    if (await keep(note.id, note.author, note.body, note.created_at))
      written.push({
        source: "reviewer",
        location: note.path ? (note.line ? `${note.path}:${note.line}` : note.path) : null,
        text: note.body,
        at: note.created_at,
      });
  for (const review of await bridge.code.listReviews(card.repo, card.pr_number))
    if (await keep(0, review.author, review.body, review.submitted_at))
      written.push({ source: "reviewer", location: null, text: review.body, at: review.submitted_at });
  for (const comment of await bridge.issues.listComments(card.repo, card.pr_number))
    if (await keep(comment.id, comment.author, comment.body, comment.created_at))
      written.push({ source: "reviewer", location: null, text: comment.body, at: comment.created_at });
  written.sort((a, b) => a.at - b.at);
  return [...items, ...written];
}

async function render(bridge: Bridge, card: Card, items: readonly FixItem[]): Promise<string[]> {
  const executions = await bridge.store.executions(card.card_id);
  const names = identityNames([...workflowOf(bridge, card).stage("Build").candidates, ...executions]);
  const clean = (text: string) =>
    redactIdentity(redact(text), names)
      .replace(/\s*\n\s*/g, " ")
      .trim();
  const lines: string[] = [];
  let bytes = HEADER.length;
  for (const [index, item] of items.entries()) {
    const line = `- [${item.source}]${item.location ? ` at ${item.location}` : ""}: ${clean(item.text)}`;
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > LIMIT) {
      lines.push(`[truncated: ${items.length - index} more comments]`);
      break;
    }
    lines.push(line);
  }
  return lines;
}

/** "fixed" | "no-findings" | "ignored" | "uncertain". Only the Build winner is reopened. */
export async function fixFromPullRequest(bridge: Bridge, card: Card, extra: string | null): Promise<string> {
  if (card.pr_number == null || card.pr_number <= 0) return "ignored";
  if (card.accepted_stage !== "Build") return "ignored";
  if (card.state === "done" || card.state === "cancelled" || card.state === "idle") return "ignored";
  const winner = await bridge.store.winner(card.card_id, "Build");
  const slot = winner?.winner_slot;
  if (!winner?.winner_execution_id || (slot !== "A" && slot !== "B" && slot !== "C")) return "ignored";
  if (!workflowOf(bridge, card).stage("Build").slots.includes(slot)) return "ignored";
  const items = await fixFeedback(bridge, card, extra);
  if (items.length === 0) {
    await bridge.store.enqueue([decisionOp(card, "intervention", "No review comments since the last build.")]);
    return "no-findings";
  }
  const feedback = [`fix-slot:${slot}`, HEADER, ...(await render(bridge, card, items))];
  if (!(await reset(bridge, card, "Build", "fix"))) return "uncertain";
  await reopen(bridge, card.card_id, "Build", null, feedback, [], card.state === "ready", {
    fix_since: bridge.store.now(),
  });
  return "fixed";
}
