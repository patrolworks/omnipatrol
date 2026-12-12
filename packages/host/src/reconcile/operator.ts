/** The commands an operator gives a card. One path for a comment, the CLI and the console. */

import { type Command, nextPhase, PHASES, type Phase, phaseOf, producerOf, sha256Hex } from "@omnipatrol/kernel";
import type { IssueState } from "../forge/ports.ts";
import { fixFromPullRequest } from "../review/fix.ts";
import { requestPullReviews } from "../review/pull-reviews.ts";
import { nativeIssue } from "../store/native-issues.ts";
import type { Card } from "../store/rows.ts";
import { block, fenceAndBlock, start, withSnapshot } from "./board.ts";
import { type Bridge, encode, withState, work } from "./context.ts";
import { deployId, requestDeploy } from "./deploy.ts";
import { decisionOp, discardRemoteOps, prOp, retainOp, statusOp } from "./outbox.ts";
import { apply } from "./selection.ts";
import { stopActive } from "./turn.ts";

const PHASE_LIST = PHASES;

export type Origin = { source: "comment" | "cli" | "console"; ref: string };

/**
 * One command on one card, whatever carried it: a comment, the CLI or the console. `issue` is what the caller already
 * read, so a comment does not read it twice.
 */
export async function runCommand(
  bridge: Bridge,
  card: Card,
  command: Command,
  origin: Origin,
  issue?: IssueState,
): Promise<string> {
  const cardId = card.card_id;
  const item = await work(bridge, cardId);
  const working = (PHASE_LIST as readonly string[]).includes(item.accepted_stage);
  switch (command.kind) {
    // Reached only by a card that is still being worked on: it is answered that there is nothing to deploy yet.
    case "deploy":
    case "deploy-confirm":
      return await requestDeploy(bridge, item, {
        id: deployId(cardId, origin.ref),
        confirm: command.kind === "deploy-confirm" || command.arg === "confirm",
        by: origin.source === "comment" ? "operator" : "the machine",
      });
    case "add":
      return `already ${cardId}`;
    case "start": {
      if (item.accepted_stage !== "Backlog" || (item.state !== "idle" && item.state !== "cancelled")) return "ignored";
      const workflow = command.arg ?? bridge.config.defaultWorkflow;
      if (!Object.hasOwn(bridge.config.workflows, workflow)) return `refused: unknown workflow ${workflow}`;
      const current = issue ?? (await bridge.issues.get(item.repo, item.issue_number));
      if (!current) return "ignored";
      await start(bridge, item, current, "Backlog", workflow);
      return "started";
    }
    case "discard": {
      const proposal = await bridge.store.q.get<{ origin: string }>("SELECT origin FROM cards WHERE id = ?", cardId);
      if (
        proposal?.origin !== "proposal" ||
        item.accepted_stage !== "Backlog" ||
        (item.state !== "idle" && item.state !== "cancelled")
      )
        return "ignored";
      const reason = command.arg?.trim() || "discarded by operator";
      const native = await nativeIssue(bridge.store, cardId);
      const discarded = withState(bridge, item, "discarded", reason);
      await bridge.store.tx(async () => {
        await bridge.store.putCard(discarded);
        if (native && native.remote_number === null) {
          // Cancel never-failed creation; if a previous attempt failed, flush recovers the remote issue and closes it.
          const pending = await bridge.store.q.get<{ last_error: string | null }>(
            "SELECT last_error FROM outboxes WHERE operation_key = ? AND state = 'pending'",
            `create-issue:${cardId}`,
          );
          if (pending && pending.last_error == null) {
            await bridge.store.q.run(
              "UPDATE outboxes SET state = 'done', remote_ref = 'discarded' WHERE operation_key = ?",
              `create-issue:${cardId}`,
            );
          }
        } else {
          const number = native?.remote_number ?? item.issue_number;
          for (const entry of discardRemoteOps(discarded, number)) await bridge.store.insertOutbox(entry);
        }
      });
      return "discarded";
    }
    case "approve":
      return await approve(bridge, item, command.arg ?? "");
    case "retry":
      return working ? operatorRetry(bridge, cardId) : "ignored";
    case "stop":
      if (item.state === "idle" || item.state === "cancelled" || item.state === "done") return "ignored";
      await fenceAndBlock(bridge, item, phaseOf(item.cursor.stage), "stopped by operator");
      return "stopped";
    case "revise":
      return working ? revise(bridge, item, command.arg ?? "") : "ignored";
    case "allow-path":
      return working ? revise(bridge, item, `allow-path ${command.arg ?? ""}`) : "ignored";
    case "fix":
      // A comment on the card issue is told where the findings are. The CLI and the console act on the card.
      if (origin.source === "comment") {
        await bridge.store.enqueue([decisionOp(item, "intervention", "Use /fix on the pull request.")]);
        return "moved";
      }
      return await fixFromPullRequest(bridge, item, command.arg);
    case "improve":
      return "ignored";
    case "review":
      // A comment on the card issue is told where the review is asked. The CLI and the console act on the card.
      if (origin.source === "comment") {
        await bridge.store.enqueue([decisionOp(item, "intervention", "Use /review on the pull request.")]);
        return "moved";
      }
      return await requestPullReviews(bridge, item);
    case "restart": {
      const target = phaseName(command.arg ?? "");
      if (!working || !target || PHASE_LIST.indexOf(target) > PHASE_LIST.indexOf(item.accepted_stage as Phase))
        return "ignored";
      const current = issue ?? (await bridge.issues.get(item.repo, item.issue_number));
      if (!current) return "ignored";
      return await restart(bridge, item, current, target);
    }
  }
}

export async function operatorRetry(bridge: Bridge, cardId: string): Promise<string> {
  const item = await work(bridge, cardId);
  if (item.state !== "blocked" && item.state !== "cancelled") return "ignored";
  if (!(await stopActive(bridge, cardId, "retry"))) {
    await block(
      bridge,
      await work(bridge, cardId),
      "a previous sandbox is still not confirmed as stopped; try /retry again",
    );
    return "uncertain";
  }
  await reopen(bridge, cardId, item.accepted_stage as Phase, "retry", item.feedback);
  return "retried";
}

export async function approve(bridge: Bridge, item: Card, selectionId: string): Promise<string> {
  if (item.state !== "awaiting_approval") return "ignored";
  const phase = item.accepted_stage as Phase;
  const winner = await bridge.store.winner(item.card_id, phase);
  const following = nextPhase(phase);
  if (!winner || winner.selection_id !== selectionId || !following) return "stale";
  await apply(bridge, item, { kind: "Dispatch", stage: producerOf(following), attempt: 1 }, []);
  return "approved";
}

async function revise(bridge: Bridge, item: Card, text: string): Promise<string> {
  let allow: string[] = [];
  let feedback = [`Operator feedback: ${text}`];
  if (text.startsWith("allow-path ")) {
    allow = [text.slice("allow-path ".length).trim()];
    feedback = [...item.feedback];
  }
  if (!(await reset(bridge, item, item.accepted_stage as Phase, "revise"))) return "uncertain";
  await bridge.store.enqueue(
    retainOp(
      bridge,
      item,
      `revise:${item.card_id}:${sha256Hex(encode(text)).slice(0, 16)}`,
      "operator-feedback",
      `The operator asked, during ${item.accepted_stage} of issue #${item.issue_number}: ${text}`,
      [`phase:${item.accepted_stage.toLowerCase()}`],
    ),
  );
  await reopen(bridge, item.card_id, item.accepted_stage as Phase, null, feedback, allow, item.state === "ready");
  return "revised";
}

async function restart(bridge: Bridge, item: Card, issue: IssueState, target: Phase): Promise<string> {
  if (!(await reset(bridge, item, target, "restart"))) return "uncertain";
  let fresh = await work(bridge, item.card_id);
  if (target === "Spec") fresh = await withSnapshot(bridge, fresh, issue);
  if (target !== "Build" && fresh.candidate_sha == null) {
    const [, base] = await bridge.code.defaultBranch(item.repo);
    fresh = { ...fresh, base_sha: base };
  }
  const ops = item.accepted_stage === target ? [] : [statusOp(fresh, item.accepted_stage, target)];
  await bridge.store.enqueue(ops, { ...fresh, accepted_stage: target });
  await reopen(bridge, item.card_id, target, null, [], [], item.state === "ready");
  return "restarted";
}

export async function reset(bridge: Bridge, item: Card, phase: Phase, why: string): Promise<boolean> {
  await bridge.store.newGeneration(item.card_id, { stage: producerOf(phase), attempt: 1 }, phase, why);
  if (await stopActive(bridge, item.card_id, why)) return true;
  await block(
    bridge,
    await work(bridge, item.card_id),
    `${why}: a previous sandbox is not confirmed as stopped; use /retry`,
  );
  return false;
}

export async function reopen(
  bridge: Bridge,
  cardId: string,
  phase: Phase,
  bump: string | null,
  feedback: readonly string[],
  allow: readonly string[] = [],
  draft = false,
  fields: Partial<Card> = {},
): Promise<void> {
  if (bump) await bridge.store.newGeneration(cardId, { stage: producerOf(phase), attempt: 1 }, phase, bump);
  const current = await work(bridge, cardId);
  const pr = current.reason.startsWith("pull request closed without merge") ? null : current.pr_number;
  const nextItem = {
    ...current,
    cursor: { stage: producerOf(phase), attempt: 1 },
    feedback: [...feedback],
    allow_protected: [...allow],
    pr_number: pr,
    ...fields,
  };
  await bridge.store.enqueue(draft ? [prOp(nextItem, "draft")] : [], withState(bridge, nextItem, "dispatch"));
}

function phaseName(arg: string): Phase | null {
  const titled = arg ? `${arg.charAt(0).toUpperCase()}${arg.slice(1).toLowerCase()}` : "";
  return (PHASE_LIST as readonly string[]).includes(titled) ? (titled as Phase) : null;
}
