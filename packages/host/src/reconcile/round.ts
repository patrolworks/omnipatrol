/** What a round still needs, and the inputs each candidate is allowed to see. */

import { readFileSync } from "node:fs";
import {
  canonicalJson,
  decide,
  isReview,
  loadRubric,
  PHASES,
  phaseOf,
  planDispatch,
  producerOf,
  producerOutcome,
  type Stage,
  view,
} from "@omnipatrol/kernel";
import { identityNames, redactIdentity } from "../plugin/index.ts";
import { isActiveBuildRound } from "../store/build-quota.ts";
import {
  AlreadyActive,
  type Artifact,
  AtCapacity,
  type Card,
  DuplicateDispatch,
  type Execution,
  newArtifact,
} from "../store/rows.ts";
import { block } from "./board.ts";
import { buildQuotaRound } from "./build-quota.ts";
import {
  acceptedProducer,
  agentFor,
  agentOf,
  artifactText,
  type Bridge,
  buildDeliveries,
  candidateArtifact,
  encode,
  guard,
  logExecution,
  must,
  pick,
  type RoundDispatch,
  rubricOf,
  winnerArtifact,
  withState,
  work,
  workflowOf,
} from "./context.ts";
import { handoffInput } from "./handoff.ts";
import { memoryInput } from "./memory-input.ts";
import { upsertRoundComment } from "./outbox.ts";
import { instructionsInput } from "./repo-instructions.ts";
import { apply, pollCandidateCi, select } from "./selection.ts";
import { stepContext } from "./step-context.ts";
import { progress } from "./turn.ts";

const BLIND = new Set(["spec", "plan", "build-report", "diff"]);

export async function roundView(bridge: Bridge, item: Card) {
  const stage = item.cursor.stage;
  if (stage === "build") return (await buildQuotaRound(bridge, item)).view;
  const attempt = item.cursor.attempt;
  const phase = phaseOf(stage);
  const wf = workflowOf(bridge, item);
  const slots = wf.stage(stage).slots;
  const maxInfra = wf.max_infra_retries;
  const current = await bridge.store.round(item.card_id, item.generation, stage, attempt);
  if (!isReview(stage)) return view(stage, slots, current, maxInfra);
  if (phase === "Build") {
    const deliveries = await buildDeliveries(bridge, item);
    const waiting = new Set(
      deliveries.filter((row) => row.checks_state == null || row.checks_state === "pending").map((row) => row.slot),
    );
    return view(
      stage,
      deliveries.map((row) => row.slot),
      current,
      maxInfra,
      waiting,
    );
  }
  const produced = view(
    producerOf(phase),
    slots,
    await bridge.store.round(item.card_id, item.generation, producerOf(phase), attempt),
    maxInfra,
  );
  return view(
    stage,
    produced.results.filter((result) => result.status === "succeeded").map((result) => result.slot),
    current,
    maxInfra,
  );
}

export async function round(bridge: Bridge, cardId: string): Promise<void> {
  let item = await work(bridge, cardId);
  const stage = item.cursor.stage;
  const phase = phaseOf(stage);
  const wf = workflowOf(bridge, item);
  if (PHASES.indexOf(phase) > PHASES.indexOf(wf.enabled_through)) {
    await block(bridge, item, `phase not enabled: ${phase}`);
    return;
  }
  if (stage === "build-review") await pollCandidateCi(bridge, item);
  let build = stage === "build" ? await buildQuotaRound(bridge, item) : null;
  let viewOf = build?.base ?? (await roundView(bridge, item));
  if (build && item.cursor.attempt === 1 && item.candidate_sha == null && build.base.dispatch.length > 0) {
    const problem = await changedMidCycle(bridge, item);
    if (problem) {
      await block(bridge, item, problem);
      return;
    }
    const [, base] = await bridge.code.defaultBranch(item.repo);
    const current = await work(bridge, cardId);
    if (!isActiveBuildRound(current, item)) return;
    item = current;
    build = await buildQuotaRound(bridge, item);
    viewOf = build.base;
    if (base !== item.base_sha && viewOf.dispatch.length > 0) {
      await block(bridge, item, "the default branch advanced since the plan; use /restart plan");
      return;
    }
  }
  if (!viewOf.done) {
    const problem = await changedMidCycle(bridge, item);
    if (problem) {
      await block(bridge, item, problem);
      return;
    }
  }
  if (build) {
    if (build.view.proposedClosures.length > 0) {
      const harnesses = new Map(
        await Promise.all(
          build.view.proposedClosures.map(
            async (hold) => [hold.slot, (await pick(bridge, "build", hold.slot, item)).harness] as const,
          ),
        ),
      );
      await bridge.store.closeBuildQuotaSlots({
        expected: item,
        slots: build.slots,
        maxInfraRetries: wf.max_infra_retries,
        holds: build.view.proposedClosures,
        harnessFor: (slot) => harnesses.get(slot) ?? "",
      });
      const current = await work(bridge, cardId);
      if (!isActiveBuildRound(current, item)) return;
      item = current;
      build = await buildQuotaRound(bridge, item);
    }
    viewOf = build.view;
    await upsertRoundComment(bridge, item);
  }
  if (viewOf.done) {
    if (isReview(stage)) await select(bridge, item, viewOf);
    else
      await apply(bridge, item, decide(item.cursor, producerOutcome(viewOf.results), bridge.rules(item)), [
        ...item.feedback,
      ]);
    return;
  }
  for (const want of viewOf.dispatch) {
    const agent = await pick(bridge, want.stage, want.slot, item);
    bridge.pending.push({
      pending: {
        card_id: cardId,
        order: item.state_since,
        reviewer: isReview(want.stage),
        slot: want.slot,
        harness: agent.harness,
      },
      want,
      generation: item.generation,
      cursor: item.cursor,
    });
  }
  if (!build) await upsertRoundComment(bridge, item);
}

export async function changedMidCycle(bridge: Bridge, item: Card): Promise<string | null> {
  const stage = item.cursor.stage;
  const rubricSha = isReview(stage) ? loadRubric(rubricOf(bridge, phaseOf(stage), item))[1] : null;
  for (const execution of await bridge.store.executions(item.card_id)) {
    if (execution.generation !== item.generation || execution.stage !== stage) continue;
    if (execution.state === "failed" || execution.state === "cancelled") continue;
    const agent = await agentOf(bridge, execution, item);
    if (!agent || execution.profile_hash !== agent.sha256) {
      return `the profile for ${stage} candidate ${execution.slot} changed during this cycle; use /retry to adopt it`;
    }
    if (rubricSha && execution.rubric_sha256 && execution.rubric_sha256 !== rubricSha) {
      return `the rubric for ${phaseOf(stage)} changed during this cycle; use /retry to adopt it`;
    }
  }
  return null;
}

export async function dispatchPending(bridge: Bridge, errors: string[]): Promise<void> {
  if (bridge.draining || bridge.pending.length === 0) return;
  const active = await bridge.store.active();
  const running: Record<string, number> = {};
  for (const execution of active) running[execution.harness] = (running[execution.harness] ?? 0) + 1;
  const chosen = planDispatch(
    bridge.pending.map((row) => row.pending),
    running,
    bridge.config.workflow_limits,
    bridge.config.runtime.max_active_executions,
    active.length,
    new Set(Object.keys(await bridge.store.activeQuotas())),
  );
  const wants = new Map(bridge.pending.map((row) => [pendingKey(row.pending), row]));
  await Promise.all(
    chosen.map((pending) =>
      guard(
        pending.card_id,
        errors,
        () => reserve(bridge, must(wants.get(pendingKey(pending)), "want missing")),
        bridge.log,
      ),
    ),
  );
}

async function reserve(bridge: Bridge, request: RoundDispatch): Promise<void> {
  const {
    want,
    pending: { card_id: cardId, harness },
  } = request;
  const expected = { card_id: cardId, generation: request.generation, cursor: request.cursor };
  let item = await work(bridge, cardId);
  if (want.stage === "build" && !isActiveBuildRound(item, expected)) return;
  if (
    want.stage === "plan" &&
    (item.generation !== expected.generation || item.cursor.attempt !== expected.cursor.attempt)
  )
    return;
  if ((item.state !== "dispatch" && item.state !== "running") || item.cursor.stage !== want.stage) return;
  const stage = want.stage;
  const base = item.base_sha;
  const head = await expectedHead(bridge, item, stage, want.slot);
  const inputs = await inputArtifacts(bridge, item, stage, want.slot);
  item = await work(bridge, cardId);
  if (
    stage === "plan" &&
    (item.generation !== expected.generation ||
      item.cursor.attempt !== expected.cursor.attempt ||
      item.base_sha !== base)
  )
    return;
  if ((item.state !== "dispatch" && item.state !== "running") || item.cursor.stage !== want.stage) return;
  if (stage === "build") {
    if (!isActiveBuildRound(item, expected) || (await expectedHead(bridge, item, stage, want.slot)) !== head) return;
    const { dispatch } = (await buildQuotaRound(bridge, item)).view;
    if (!dispatch.some((next) => next.slot === want.slot && next.infra_retry === want.infra_retry)) return;
  }
  if (!inputs) {
    await block(bridge, item, `an approved input for ${stage} is missing; use /restart`);
    return;
  }
  for (const artifact of inputs) await bridge.store.putArtifact(artifact);
  const ref = await pick(bridge, stage, want.slot, item);
  if (ref.harness !== harness) return;
  const agent = await agentFor(bridge, stage, want.slot, item);
  const rubricSha = isReview(stage) ? loadRubric(rubricOf(bridge, phaseOf(stage), item))[1] : null;
  let execution: Execution;
  try {
    execution = await bridge.store.reserve(cardId, item.cursor, want.slot, want.infra_retry, {
      harness: ref.harness,
      model: ref.model,
      effort: ref.effort,
      profileHash: agent.sha256,
      profile: ref.agent,
      configHash: bridge.config.configHash,
      inputs: inputs.map((artifact) => ({ kind: artifact.kind, id: artifact.artifact_id, sha256: artifact.sha256 })),
      timeoutS: bridge.config.timeout(stage),
      maxActive: bridge.config.runtime.max_active_executions,
      expectedHead: head,
      rubricSha256: rubricSha,
    });
  } catch (exc) {
    if (exc instanceof AlreadyActive || exc instanceof AtCapacity) return;
    if (exc instanceof DuplicateDispatch) {
      await block(bridge, item, `dispatch already happened: ${exc.message}; use /retry`);
      return;
    }
    throw exc;
  }
  const current = await work(bridge, cardId);
  if (current.state === "dispatch") await bridge.store.upsertCard(withState(bridge, current, "running"));
  bridge.dispatched += 1;
  await logExecution(bridge, "info", "execution.dispatched", execution);
  await progress(bridge, execution);
}

export async function expectedHead(bridge: Bridge, item: Card, stage: Stage, slot: string): Promise<string> {
  const base = must(item.base_sha, "base sha missing");
  if (stage === "build-review") {
    const producer = await acceptedProducer(bridge, item, "Build", item.cursor.attempt, slot);
    return must(producer?.candidate_sha, "candidate sha missing");
  }
  if (stage === "build" && item.cursor.attempt > 1) {
    const previous = await bridge.store.selection(item.card_id, item.generation, "Build", item.cursor.attempt - 1);
    if (previous?.winner_slot && item.candidate_sha) return item.candidate_sha;
    const same = await acceptedProducer(bridge, item, "Build", item.cursor.attempt - 1, slot);
    if (same?.candidate_sha) return same.candidate_sha;
  }
  return stage === "build" && item.candidate_sha ? item.candidate_sha : base;
}

async function inputArtifacts(bridge: Bridge, item: Card, stage: Stage, slot: string) {
  const issue = item.issue_artifact_id ? await bridge.store.getArtifact(item.issue_artifact_id) : null;
  const spec = await winnerArtifact(bridge, item, "Spec", "spec");
  const plan = await winnerArtifact(bridge, item, "Plan", "plan");
  const found = await foundInputs(bridge, item, stage, slot, issue, spec, plan);
  if (found.some((artifact) => artifact == null)) return null;
  const out = found.filter((artifact): artifact is NonNullable<typeof artifact> => artifact != null);
  if (stage === "plan" || stage === "build") {
    const handoff = await handoffInput(bridge, item, stage, stage === "plan" ? spec : plan);
    if (handoff) out.push(handoff);
  }
  const agent = await pick(bridge, stage, slot, item);
  const kinds = bridge.config.contextsFor(item.repo, agent);
  if (!isReview(stage) && kinds.includes("memory") && bridge.memory?.enabled) {
    const approved = stage === "plan" ? spec : stage === "build" ? plan : null;
    const memory = await memoryInput(bridge, item, stage, approved);
    if (memory) out.push(memory);
  }
  if (issue) {
    const head = await expectedHead(bridge, item, stage, slot);
    for (const kind of ["codebase", "repo"] as const) {
      if (!kinds.includes(kind)) continue;
      const context = await stepContext(bridge, item, stage, head, kind, [issue, spec ?? issue]);
      if (context) out.push(context);
    }
    // The impact of the change is for the Build reviewer only, at the commit it reviews.
    const report = stage === "build-review" ? found.at(-1) : null;
    if (stage === "build-review" && kinds.includes("impact") && report) {
      const context = await stepContext(bridge, item, stage, head, "impact", [spec ?? issue, report]);
      if (context) out.push(context);
    }
    const instructions = await instructionsInput(bridge, item, stage, head);
    if (instructions) out.push(instructions);
  }
  if (!isReview(stage)) return out;
  const rubricPath = rubricOf(bridge, phaseOf(stage), item);
  const extra = [newArtifact(item.card_id, null, "rubric", new Uint8Array(readFileSync(rubricPath)))];
  if (stage === "build-review") {
    const producer = must(
      await acceptedProducer(bridge, item, "Build", item.cursor.attempt, slot),
      "build producer missing",
    );
    const head = must(producer.candidate_sha, "candidate sha missing");
    const expected = must(producer.expected_head, "expected head missing");
    extra.push(newArtifact(item.card_id, null, "diff", await bridge.code.diff(item.repo, expected, head)));
    extra.push(
      newArtifact(item.card_id, null, "checks", canonicalJson({ head_sha: head, state: producer.checks_state })),
    );
  }
  const names = identityNames(
    await Promise.all(
      workflowOf(bridge, item)
        .stage(stage)
        .slots.map((name) => agentFor(bridge, producerOf(phaseOf(stage)), name, item)),
    ),
  );
  return [...out, ...extra].map((artifact) =>
    BLIND.has(artifact.kind)
      ? newArtifact(item.card_id, null, artifact.kind, encode(redactIdentity(artifactText(artifact.data), names)))
      : artifact,
  );
}

async function foundInputs(
  bridge: Bridge,
  item: Card,
  stage: Stage,
  slot: string,
  issue: Artifact | null,
  spec: Artifact | null,
  plan: Artifact | null,
): Promise<(Artifact | null)[]> {
  switch (stage) {
    case "spec":
      return [issue];
    case "plan":
      return [issue, spec];
    case "build":
      return [spec, plan];
    case "spec-review":
      return [issue, await candidateArtifact(bridge, item, "Spec", slot, "spec")];
    case "plan-review":
      return [spec, await candidateArtifact(bridge, item, "Plan", slot, "plan")];
    case "build-review":
      return [spec, plan, await candidateArtifact(bridge, item, "Build", slot, "build-report")];
  }
}

function pendingKey(pending: { card_id: string; slot: string; reviewer: boolean }): string {
  return `${pending.card_id}:${pending.slot}:${pending.reviewer}`;
}
