/** What happens to a card: start, snapshot, cancellation and the pull request. */

import { decide, isReview, issueSnapshotHash, type Phase, phaseOf, producerOf } from "@omnipatrol/kernel";
import type { IssueState } from "../forge/ports.ts";
import { type Card, newArtifact, newCard } from "../store/rows.ts";
import { reconcileCiMemory } from "./ci-memory.ts";
import { type Bridge, cardFields, encode, must, rememberProblem, withState, work } from "./context.ts";
import { cleanupOps, decisionOp, prOp, statusOp } from "./outbox.ts";
import { apply } from "./selection.ts";
import { stopActive } from "./turn.ts";

/** Read again this much of the past: clocks differ, and a comment is applied once anyway. */
export const OVERLAP_SECONDS = 120;

/** A card for an issue, before anything was started. */
export async function createCard(
  bridge: Bridge,
  at: { repo: string; issue_number: number },
  issue: IssueState,
  mirrorItemId: string | null,
  commentsFrom: number = bridge.store.now() - OVERLAP_SECONDS,
): Promise<Card> {
  const card = newCard({
    card_id: await bridge.store.newCardId(),
    repo: at.repo,
    issue_number: at.issue_number,
    title: issue.title,
    body: issue.body,
    mirror_item_id: mirrorItemId,
    comments_from: commentsFrom,
    accepted_stage: "Backlog",
    cursor: { stage: "spec", attempt: 1 },
  });
  await bridge.store.upsertCard(card);
  return card;
}

/** Start the Spec. `shown` is the column the mirror already has, when the start was a move there. */
export async function start(
  bridge: Bridge,
  item: Card,
  issue: IssueState,
  shown = "Backlog",
  workflowName?: string | null,
): Promise<void> {
  const workflow = workflowName || item.workflow || bridge.config.defaultWorkflow;
  const [, base] = await bridge.code.defaultBranch(item.repo);
  let current = item;
  if ((await bridge.store.executions(item.card_id)).length > 0) {
    await bridge.store.newGeneration(item.card_id, { stage: "spec", attempt: 1 }, "Spec", "new start");
    current = await work(bridge, item.card_id);
  }
  const ops = shown === "Spec" ? [] : [statusOp(current, shown, "Spec")];
  const snap = await withSnapshot(bridge, current, issue);
  const next = {
    ...snap,
    workflow,
    accepted_stage: "Spec",
    base_sha: snap.candidate_sha ? snap.base_sha : base,
    cursor: { stage: "spec" as const, attempt: 1 },
    feedback: [],
  };
  await bridge.store.enqueue(ops, withState(bridge, next, "dispatch"));
}

export async function withSnapshot(bridge: Bridge, item: Card, issue: IssueState): Promise<Card> {
  const art = newArtifact(item.card_id, null, "issue", encode(`# ${issue.title}\n\n${issue.body}\n`));
  await bridge.store.putArtifact(art);
  return {
    ...item,
    title: issue.title,
    body: issue.body,
    issue_snapshot_hash: issueSnapshotHash(issue.title, issue.body),
    issue_artifact_id: art.artifact_id,
  };
}

export async function cancel(bridge: Bridge, item: Card, why: string, accepted: string): Promise<void> {
  await reconcileCiMemory(bridge, item, null);
  const phase = phaseOf(item.cursor.stage);
  await bridge.store.newGeneration(item.card_id, { stage: producerOf(phase), attempt: 1 }, phase, why);
  const stopped = await stopActive(bridge, item.card_id, why);
  const reason = stopped ? why : `${why}; a running sandbox could not be confirmed as stopped`;
  const fresh = { ...(await work(bridge, item.card_id)), accepted_stage: accepted };
  await bridge.store.enqueue(
    [decisionOp(fresh, "intervention", `Cancelled: ${reason}.`), ...(await cleanupOps(bridge, fresh))],
    withState(bridge, fresh, "cancelled", reason),
  );
}

export async function snapshot(bridge: Bridge, cardId: string, issue: IssueState): Promise<void> {
  const item = await work(bridge, cardId);
  if (item.state === "idle" || item.state === "cancelled" || item.state === "done" || item.issue_snapshot_hash == null)
    return;
  if (issueSnapshotHash(issue.title, issue.body) === item.issue_snapshot_hash) return;
  const reason = "the issue title or body changed after the work started; use /restart spec";
  if (!alreadyBlocked(item, reason)) await fenceAndBlock(bridge, item, phaseOf(item.cursor.stage), reason);
}

export function alreadyBlocked(item: Card, reason: string): boolean {
  return item.state === "blocked" && item.reason.startsWith(reason);
}

export async function fenceAndBlock(bridge: Bridge, item: Card, phase: Phase, reason: string): Promise<void> {
  const wasReady = item.state === "ready";
  await bridge.store.newGeneration(item.card_id, { stage: producerOf(phase), attempt: 1 }, phase, reason);
  let text = reason;
  if (!(await stopActive(bridge, item.card_id, reason)))
    text += " (a running sandbox could not be confirmed as stopped)";
  await block(bridge, await work(bridge, item.card_id), text, wasReady);
}

export async function block(bridge: Bridge, item: Card, reason: string, draft = false): Promise<void> {
  const ops = [decisionOp(item, "intervention", `Blocked: ${reason}`)];
  if (draft) ops.push(prOp(item, "draft"));
  await rememberProblem(bridge, item.card_id, null, "blocked", reason);
  bridge.log.warn("work.blocked", { ...cardFields(item), generation: item.generation, reason });
  await bridge.store.enqueue(ops, withState(bridge, item, "blocked", reason));
}

export async function pullRequest(bridge: Bridge, item: Card): Promise<void> {
  const number = must(item.pr_number, "pull request missing");
  const pr = await bridge.code.getPr(item.repo, number);
  if (pr.merged) {
    await reconcileCiMemory(bridge, item, null);
    const compliant = item.state === "ready" && pr.head_sha === item.candidate_sha;
    const decision = decide({ stage: "build-review", attempt: 1 }, { kind: "Merged", compliant }, bridge.rules(item));
    if (decision.kind === "Done") {
      const done = { ...item, accepted_stage: "Done" };
      await bridge.store.enqueue(
        [
          statusOp(item, item.accepted_stage, "Done"),
          {
            operation_key: `close:${item.card_id}:${pr.number}`,
            card_id: item.card_id,
            type: "close",
            payload: { repo: item.repo, n: item.issue_number },
          },
          {
            operation_key: `label:${item.card_id}:${pr.number}`,
            card_id: item.card_id,
            type: "label",
            payload: { repo: item.repo, n: item.issue_number },
          },
          decisionOp(item, "merge", `Pull request #${pr.number} was merged; delivered.`, [
            pr.merge_commit_sha || pr.head_sha,
          ]),
          ...(await cleanupOps(bridge, item)),
        ],
        withState(bridge, done, "done"),
      );
    } else if (decision.kind === "RecordViolation" && !alreadyBlocked(item, decision.reason)) {
      await fenceAndBlock(bridge, item, "Build", decision.reason);
    }
    return;
  }
  if (pr.state !== "open") {
    await reconcileCiMemory(bridge, item, null);
    const decision = decide({ stage: "build-review", attempt: 1 }, { kind: "ClosedUnmerged" }, bridge.rules(item));
    if (decision.kind === "Block" && !alreadyBlocked(item, decision.reason))
      await fenceAndBlock(bridge, item, "Build", decision.reason);
    return;
  }
  if (item.candidate_sha && pr.head_sha !== item.candidate_sha && phaseOf(item.cursor.stage) === "Build") {
    await reconcileCiMemory(bridge, item, pr.head_sha);
    const reason = `the pull request head changed outside Patrol (${pr.head_sha.slice(0, 12)}); approvals no longer apply`;
    if (!alreadyBlocked(item, reason)) await fenceAndBlock(bridge, item, "Build", reason);
  }
}

export async function pollCi(bridge: Bridge, item: Card): Promise<void> {
  const sha = must(item.candidate_sha, "candidate sha missing");
  const checks = await bridge.code.checks(item.repo, sha, bridge.config.requiredChecks(item.repo));
  await reconcileCiMemory(bridge, item, sha, checks);
  if (checks.state === "pending") {
    if (bridge.store.now() - item.state_since > bridge.config.runtime.build_timeout_seconds) {
      await block(bridge, item, "required checks did not finish in time");
    }
    return;
  }
  await bridge.store.recordPrCheck(item.card_id, sha, checks.state);
  if (checks.state !== "success") {
    const named = checks.failed.join(", ") || "none named";
    await rememberProblem(bridge, item.card_id, null, "ci", `pull request checks ${checks.state}: ${named}`);
  }
  await apply(
    bridge,
    item,
    decide(item.cursor, { kind: "BuildVerdict", ci: checks.state, reason: `CI ${checks.state}` }, bridge.rules(item)),
    checks.failed.map((name) => `Required check failed: ${name}`),
  );
}

export async function convergeLabel(bridge: Bridge, cardId: string, labels: readonly string[]): Promise<void> {
  const item = await bridge.store.getCard(cardId);
  if (!item) return;
  const want = labelFor(item);
  const have = labels.filter((label) => label.startsWith("patrol:"));
  const expected = want ? [want] : [];
  if (have.length !== expected.length || have.some((label, index) => label !== expected[index])) {
    await bridge.issues.setOperationalLabel(item.repo, item.issue_number, want);
  }
}

export function labelFor(item: Card): string | null {
  if (item.state === "dispatch" || item.state === "running") {
    return isReview(item.cursor.stage) ? "patrol:reviewing" : "patrol:running";
  }
  if (item.state === "blocked") return "patrol:blocked";
  if (item.state === "awaiting_approval" || item.state === "ready") return "patrol:ready";
  if (item.state === "awaiting_ci") return "patrol:reviewing";
  return null;
}
