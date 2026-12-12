import { recordDeliveryUrl, remoteNumber } from "../store/native-issues.ts";
/** Choose a winner and move the card to the decision that follows. */

import type { Checks, Evidence } from "@omnipatrol/kernel";
import {
  buildGates,
  select as choose,
  type Decision,
  decide,
  loadRubric,
  loadScoreReceipt,
  type Phase,
  type ProducerResult,
  phaseOf,
  planGates,
  type RoundView,
  specGates,
} from "@omnipatrol/kernel";
import type { Card, Execution, SelectionRow } from "../store/rows.ts";
import { block } from "./board.ts";
import {
  acceptedProducer,
  artifactText,
  type Bridge,
  buildDeliveries,
  cardFields,
  hexId,
  logExecution,
  must,
  rememberProblem,
  rubricOf,
  tokensOf,
  winnerArtifact,
  withRepo,
  withState,
  work,
  workflowOf,
} from "./context.ts";
import {
  cleanupOps,
  commentOp,
  decisionOp,
  lessons,
  prOp,
  scoreboardOp,
  statusOp,
  upsertRoundComment,
} from "./outbox.ts";
import { PublishConflict } from "./ports.ts";
import { markerKey, renderArtifact } from "./trace.ts";

export async function pollCandidateCi(bridge: Bridge, item: Card): Promise<void> {
  for (const execution of await buildDeliveries(bridge, item)) {
    if (execution.checks_state != null && execution.checks_state !== "pending") continue;
    const checks = await bridge.code.checks(
      item.repo,
      execution.candidate_sha,
      bridge.config.requiredChecks(item.repo),
    );
    let state = checks.state;
    const since = execution.finished_at ?? execution.created_at;
    if (state === "pending" && bridge.store.now() - since > bridge.config.runtime.build_timeout_seconds)
      state = "infra";
    if (state !== execution.checks_state) {
      await bridge.store.annotate(execution.execution_id, { checks_state: state });
      if (state === "failure" || state === "infra") {
        await rememberProblem(
          bridge,
          item.card_id,
          execution.execution_id,
          "ci",
          `candidate checks ${state}: ${checks.failed.join(", ") || "none named"}`,
        );
      }
    }
  }
}

export async function select(bridge: Bridge, item: Card, viewOf: RoundView): Promise<void> {
  const phase = phaseOf(item.cursor.stage);
  const attempt = item.cursor.attempt;
  if (await bridge.store.selection(item.card_id, item.generation, phase, attempt)) return;
  const [rubric, rubricSha] = loadRubric(rubricOf(bridge, phase, item));
  const reviews = new Map(viewOf.results.map((result) => [result.slot, result]));
  const evidence: Evidence[] = [];
  const producers: Record<string, Execution> = {};
  const closed =
    phase === "Build"
      ? new Set((await bridge.store.buildQuotaClosures(item.card_id, item.generation, attempt)).map((row) => row.slot))
      : null;
  for (const slot of workflowOf(bridge, item).stage(phase).slots) {
    if (closed?.has(slot)) continue;
    const producer = await acceptedProducer(bridge, item, phase, attempt, slot);
    if (!producer) continue;
    producers[slot] = producer;
    const gates = await gateResults(bridge, item, phase, producer, rubric);
    const review = reviews.get(slot);
    let score = null;
    let failed: string | null = review ? null : "not reviewed (no candidate commit)";
    if (review && (review.status === "scored" || review.status === "blocked") && review.execution) {
      const execution = await reviewExecution(bridge, item, slot, review.execution.infra_retry);
      const receipt = execution ? await bridge.store.receiptOf(execution.execution_id) : null;
      score = receipt ? loadScoreReceipt(receipt.result_json) : null;
    } else if (review) failed = review.reason || "review failed";
    const main = (await bridge.store.artifactsOf(producer.execution_id)).find(
      (artifact) => artifact.kind === "spec" || artifact.kind === "plan" || artifact.kind === "patch",
    );
    evidence.push({
      slot,
      gates,
      score,
      review_failed: failed,
      size: main ? main.data.byteLength : 0,
      tokens: tokensOf(producer),
      latency_seconds: producer.run_seconds ?? 0,
    });
  }
  const chosen = choose(rubric, evidence);
  for (const [slot, ok] of Object.entries(chosen.eligible)) {
    const producer = producers[slot];
    if (!ok && producer)
      await rememberProblem(
        bridge,
        item.card_id,
        producer.execution_id,
        "ineligible",
        `${phase} candidate: ${chosen.reasons[slot] ?? ""}`,
      );
  }
  const winner = chosen.winner ? producers[chosen.winner] : undefined;
  const row: SelectionRow = {
    selection_id: hexId("s"),
    card_id: item.card_id,
    generation: item.generation,
    phase,
    attempt,
    winner_slot: chosen.winner,
    winner_execution_id: winner?.execution_id ?? null,
    rubric_sha256: rubricSha,
    totals: chosen.totals,
    eligible: chosen.eligible,
    reasons: chosen.reasons,
    tiebreak: chosen.tiebreak,
    feedback: chosen.feedback,
    created_at: 0,
    invalidated_at: null,
    exported_at: null,
    scores_exported_at: null,
  };
  let next = item;
  const ops = [
    scoreboardOp(item, row, rubric, evidence, producers),
    ...lessons(bridge, item, row, evidence, producers),
  ];
  if (winner && phase === "Build") {
    const published = await publish(bridge, item, winner);
    if (typeof published === "string") {
      await block(bridge, item, published);
      return;
    }
    next = published;
    ops.push(...(await cleanupOps(bridge, item)));
  } else if (winner) {
    const art = must(
      (await bridge.store.artifactsOf(winner.execution_id)).find((artifact) => artifact.kind === phase.toLowerCase()),
      "winning artifact missing",
    );
    ops.push(
      commentOp(
        item,
        `artifact:${art.artifact_id}`,
        markerKey("artifact_id", art.artifact_id),
        renderArtifact(art.kind, art.artifact_id, art.sha256, artifactText(art.data)),
      ),
    );
    if (phase === "Plan") {
      const parsed = JSON.parse(await receiptJson(bridge, winner)) as ProducerResult;
      next = { ...next, scope: parsed.scope };
    }
  }
  const decision = decide(item.cursor, { kind: winner ? "ReviewApproved" : "ChangesRequested" }, bridge.rules(item));
  const [moved, more] = await transition(bridge, next, decision, item.feedback, row);
  await bridge.store.recordSelection(row, [...ops, ...more], moved);
  bridge.log.info("selection.recorded", {
    ...cardFields(item),
    generation: row.generation,
    phase: row.phase,
    attempt: row.attempt,
    winner_slot: row.winner_slot ?? "none",
  });
  await upsertRoundComment(bridge, await work(bridge, item.card_id), item.cursor.stage, attempt, true);
}

async function reviewExecution(
  bridge: Bridge,
  item: Card,
  slot: string,
  infraRetry: number,
): Promise<Execution | null> {
  return (
    (await bridge.store.round(item.card_id, item.generation, item.cursor.stage, item.cursor.attempt)).find(
      (execution) => execution.slot === slot && execution.infra_retry === infraRetry,
    ) ?? null
  );
}

async function receiptJson(bridge: Bridge, execution: Execution): Promise<string> {
  return must(await bridge.store.receiptOf(execution.execution_id), "receipt missing").result_json;
}

async function gateResults(
  bridge: Bridge,
  item: Card,
  phase: Phase,
  producer: Execution,
  rubric: ReturnType<typeof loadRubric>[0],
) {
  const arts = new Map(
    (await bridge.store.artifactsOf(producer.execution_id)).map((artifact) => [artifact.kind, artifact]),
  );
  if (phase === "Spec") return specGates(artifactText(must(arts.get("spec"), "spec missing").data), rubric);
  if (phase === "Plan") {
    const spec = await winnerArtifact(bridge, item, "Spec", "spec");
    return planGates(
      artifactText(must(arts.get("plan"), "plan missing").data),
      spec ? artifactText(spec.data) : "",
      rubric,
    );
  }
  const checks = checkState(producer.checks_state);
  const why = producer.candidate_sha ? "" : producer.reason || "the patch could not be committed";
  return buildGates(must(arts.get("patch"), "patch missing").data, producer.candidate_sha != null, why, checks, rubric);
}

function checkState(state: string | null): Checks {
  if (state === "success" || state === "failure" || state === "pending" || state === "infra") return state;
  return "infra";
}

async function publish(bridge: Bridge, item: Card, winner: Execution): Promise<Card | string> {
  const commit = must(winner.candidate_sha, "candidate sha missing");
  const tree = must(winner.tree_hash, "tree hash missing");
  const report = (await bridge.store.artifactsOf(winner.execution_id)).find(
    (artifact) => artifact.kind === "build-report",
  );
  const text = report ? artifactText(report.data) : "";
  const number = await remoteNumber(bridge.store, item.repo, item.issue_number);
  const reference = number == null ? "" : `Closes #${number}\n\n`;
  const body = `${reference}Prepared by Patrol from candidate ${winner.slot} (${winner.harness}/${winner.model}). Human review and squash merge are required.\n\n### Build report\n${text}`;
  try {
    const published = await withRepo(bridge, item.repo, () =>
      bridge.publisher.publish({
        repo: item.repo,
        issue: number ?? item.issue_number,
        ...(item.issue_source === "native" ? { branch: `patrol/issue-${item.card_id}` } : {}),
        title: `Patrol: ${number == null ? item.card_id : `issue #${number}`}`,
        commit_sha: commit,
        tree_sha: tree,
        expected_remote: item.candidate_sha,
        body,
      }),
    );
    if (published.url) await recordDeliveryUrl(bridge.store, item.card_id, published.url);
    return {
      ...item,
      delivery_kind: published.pr_number < 0 ? "branch" : "pr",
      candidate_sha: published.commit_sha,
      pr_number: published.pr_number,
      fix_since: bridge.store.now(),
    };
  } catch (exc) {
    if (exc instanceof PublishConflict) return `publication conflict: ${exc.message}`;
    throw exc;
  }
}

export async function apply(
  bridge: Bridge,
  item: Card,
  decision: Decision,
  feedback: readonly string[],
): Promise<void> {
  const [next, ops] = await transition(bridge, item, decision, feedback, null);
  await bridge.store.enqueue(ops, next);
}

export async function finishItem(
  bridge: Bridge,
  item: Card,
  execution: Execution,
  to: "failed" | "cancelled" | "uncertain",
  reason: string,
): Promise<void> {
  const current = await work(bridge, item.card_id);
  const [next, ops] = await transition(bridge, current, { kind: "Block", reason }, current.feedback, null);
  await bridge.store.finish(execution.execution_id, to, reason, ops, next);
  await logExecution(bridge, "warn", `execution.${to}`, execution, { reason });
}

export async function transition(
  bridge: Bridge,
  item: Card,
  decision: Decision,
  feedback: readonly string[],
  selection: SelectionRow | null,
): Promise<[Card, ReturnType<typeof statusOp>[]]> {
  switch (decision.kind) {
    case "Dispatch": {
      const phase = phaseOf(decision.stage);
      let ops: ReturnType<typeof statusOp>[] = [];
      let next = { ...item, cursor: { stage: decision.stage, attempt: decision.attempt } };
      if (phase !== item.accepted_stage) {
        ops = [
          statusOp(item, item.accepted_stage, phase),
          decisionOp(item, "handoff", `${item.accepted_stage} approved; handing off to ${phase}.`),
        ];
        next = { ...next, accepted_stage: phase, feedback: [] };
      } else next = { ...next, feedback: [...feedback] };
      return [withState(bridge, next, "dispatch"), ops];
    }
    case "AwaitApproval": {
      const id = selection?.selection_id ?? "?";
      const text = `${decision.phase} has a winner and is waiting for an operator. Comment \`/approve ${id}\` to continue.`;
      return [withState(bridge, item, "awaiting_approval"), [decisionOp(item, "handoff", text)]];
    }
    case "AwaitCi":
      return [withState(bridge, item, "awaiting_ci"), []];
    case "MarkReady": {
      const delivery =
        bridge.config.backend(item.repo).kind === "local"
          ? `Review and integrate branch patrol/issue-${item.card_id}.`
          : `Review and squash merge pull request #${item.pr_number}.`;
      const text = `Candidate ${item.candidate_sha} won the review and is green. ${delivery}`;
      return [withState(bridge, item, "ready"), [prOp(item, "ready"), decisionOp(item, "ready", text)]];
    }
    case "Block":
      await rememberProblem(bridge, item.card_id, null, "blocked", decision.reason);
      bridge.log.warn("work.blocked", {
        ...cardFields(item),
        generation: item.generation,
        reason: decision.reason,
      });
      return [
        withState(bridge, item, "blocked", decision.reason),
        [decisionOp(item, "intervention", `Blocked: ${decision.reason}`)],
      ];
    case "Done":
    case "RecordViolation":
      throw new Error("merge decisions are handled by the pull request");
  }
}
