/** Operator commands. A comment is applied once, and only with real write permission. */

import { authorize, type Comment, parseCommand as parse } from "@omnipatrol/kernel";
import type { IssueState } from "../forge/ports.ts";
import { improveComment } from "../improve/trigger.ts";
import { type Bridge, commentSource, work } from "./context.ts";
import { runCommand } from "./operator.ts";

export async function commands(bridge: Bridge, cardId: string, issue: IssueState): Promise<void> {
  const { repo, issue_number, comments_from } = await work(bridge, cardId);
  if (issue.updated_at && bridge.commentMark.get(cardId) === issue.updated_at) return;
  const source = commentSource(bridge, repo);
  for (const comment of await bridge.issues.listComments(repo, issue_number)) {
    const command = parse(comment.body);
    if (!command || comment.created_at < comments_from || (await bridge.store.seenEvent(source, String(comment.id))))
      continue;
    let outcome = "unauthorized";
    if (await authorized(bridge, repo, comment))
      outcome =
        command.kind === "improve"
          ? await improveComment(bridge, repo, issue_number, comment)
          : await runCommand(
              bridge,
              await work(bridge, cardId),
              command,
              { source: "comment", ref: String(comment.id) },
              issue,
            );
    await bridge.store.markEvent(source, String(comment.id), cardId, command.kind, outcome);
  }
  if (issue.updated_at) {
    const stamp = Date.parse(issue.updated_at);
    if (Number.isFinite(stamp) && stamp / 1000 < bridge.store.now() - 120)
      bridge.commentMark.set(cardId, issue.updated_at);
  }
}

export async function authorized(bridge: Bridge, repo: string, comment: Comment): Promise<boolean> {
  const operators = new Set(bridge.config.operators(repo));
  if (!authorize(comment, { operators, permission: "write", bot_login: bridge.issues.botLogin(repo) })) return false;
  const permission = await bridge.issues.permission(repo, comment.author);
  return authorize(comment, { operators, permission, bot_login: bridge.issues.botLogin(repo) });
}
