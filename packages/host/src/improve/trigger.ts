/** `/improve` asked in a comment: one queue row, and the answer updated in place. */

import type { Comment } from "@omnipatrol/kernel";
import type { Bridge } from "../reconcile/context.ts";
import { saveImproveRun } from "../store/improve.ts";
import { improveMarker, improveReply } from "./runs.ts";

export const IMPROVE_DISABLED = "Improve is not configured for this repository.";

/**
 * The comment's focus is the rest of its first line; the marker keeps one reply per request. A comment seen twice
 * queues once, because the source ref is the comment's.
 */
export async function improveComment(bridge: Bridge, repo: string, number: number, comment: Comment): Promise<string> {
  const command = bridge.config.improve(repo);
  if (!command) {
    const marker = `<!-- patrol:improve:none:${comment.id} -->`;
    await bridge.issues.upsertComment(repo, number, marker, `${marker}\n${IMPROVE_DISABLED}`);
    return "disabled";
  }
  const focus =
    comment.body
      .replaceAll("\r\n", "\n")
      .split("\n")[0]
      ?.replace(/^\/improve\s*/, "")
      .trim() || null;
  const run = await saveImproveRun(bridge.store, {
    repo,
    requested_by: comment.author,
    source: "comment",
    source_ref: `comment:${repo}:${number}:${comment.id}`,
    focus,
  });
  if (!run) return "ignored";
  await bridge.issues.upsertComment(repo, number, improveMarker(run.id), improveReply(run.id, "Improve queued."));
  return "queued";
}

/** The state of a queued request, written where it was asked. Called when it starts and when it ends. */
export async function replyImprove(
  bridge: Bridge,
  repo: string,
  number: number,
  id: number,
  text: string,
): Promise<void> {
  await bridge.issues.upsertComment(repo, number, improveMarker(id), improveReply(id, text));
}
