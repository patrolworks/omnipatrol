/** One candidate turn: create the sandbox, watch it, and accept or fail the result. */

import {
  ContractError,
  classify,
  isReview,
  loadRubric,
  type ProducerResult,
  parseResult,
  phaseOf,
  QUOTA_PREFIX,
  rubricPrompt,
  type ScoreResult,
  sha256Hex,
  type TaskEnvelope,
} from "@omnipatrol/kernel";
import { isGithubRepo } from "../forge/open.ts";
import { bundleFiles, normalizeSkillsUsed, taskText } from "../plugin/index.ts";
import { IN_DIR, OUT_DIR, RUN_DIR, RuntimeDown, RuntimeRejected, SKILLS_DIR, turnSeconds } from "../runtime/types.ts";
import type { ExecField, Execution, FieldValue, Receipt } from "../store/rows.ts";
import { type Card, newArtifact } from "../store/rows.ts";
import { redact } from "../tracepatrol/redact.ts";
import {
  agentFor,
  agentOf,
  artifactText,
  type Bridge,
  encode,
  FILENAMES,
  hexId,
  logExecution,
  MAX_PATCH_BYTES,
  MAX_RESULT_BYTES,
  MAX_TEXT_BYTES,
  modelsMatch,
  must,
  rememberProblem,
  rubricOf,
  sandboxName,
  withRepo,
  work,
} from "./context.ts";
import { upsertRoundComment } from "./outbox.ts";
import { PatchRejected, PublishConflict } from "./ports.ts";
import { finishItem } from "./selection.ts";

export async function progress(bridge: Bridge, execution: Execution): Promise<void> {
  const item = await work(bridge, execution.card_id);
  let current = execution;
  if (current.generation !== item.generation) {
    await stopExecution(bridge, current, "superseded");
    return;
  }
  if (current.state === "uncertain") return;
  if (current.state === "intent") {
    const agent = await agentOf(bridge, current);
    if (!agent || agent.sha256 !== current.profile_hash) {
      await finishItem(
        bridge,
        item,
        current,
        "cancelled",
        `the profile for ${current.stage} changed before the sandbox was created`,
      );
      return;
    }
    await bridge.store.advance(current.execution_id, "creating", { sandbox: sandboxName(current.dispatch_key) });
    current = await bridge.store.getExecution(current.execution_id);
  }
  if (current.state === "creating") {
    const sandbox = must(current.sandbox, "sandbox missing");
    const harness = must(bridge.harnesses[current.harness], `unknown harness ${current.harness}`);
    try {
      await bridge.runtime.create({
        name: sandbox,
        ...bridge.config.sandbox(item.repo),
        providers: isGithubRepo(bridge.config, item.repo)
          ? [...harness.providers, bridge.config.account(item.repo).sandbox_provider]
          : harness.providers,
        labels: {
          "patrol.work": current.card_id.replaceAll("/", "_").replaceAll("#", "-"),
          "patrol.execution": current.execution_id,
          "patrol.stage": current.stage,
          "patrol.slot": current.slot,
        },
      });
    } catch (exc) {
      if (exc instanceof Error && exc.name === "RuntimeAmbiguous") return;
      if (exc instanceof Error && exc.name === "RuntimeDown") {
        await infra(bridge, item, current, `OpenShell unavailable: ${exc.message}`);
        return;
      }
      if (exc instanceof Error && exc.name === "RuntimeRejected") {
        await infra(bridge, item, current, `OpenShell refused the sandbox: ${exc.message}`);
        return;
      }
      throw exc;
    }
    await bridge.store.advance(current.execution_id, "provisioning");
    current = await bridge.store.getExecution(current.execution_id);
  }
  if ((current.state === "provisioning" || current.state === "running") && bridge.store.now() > current.deadline) {
    await infra(bridge, item, current, "deadline exceeded");
    return;
  }
  if (current.state === "provisioning") await provision(bridge, item, current);
  else if (current.state === "running") await watch(bridge, item, current);
  else if (current.state === "collecting") await collect(bridge, item, current);
}

async function provision(bridge: Bridge, item: Card, execution: Execution): Promise<void> {
  const sandbox = must(execution.sandbox, "sandbox missing");
  must(execution.expected_head, "expected head missing");
  const status = await bridge.runtime.status(sandbox);
  if (status === "failed" || status === "missing") {
    await infra(bridge, item, execution, `the sandbox is ${status}`);
    return;
  }
  if (status === "provisioning") return;
  const [text, files, skillFiles] = await taskFiles(bridge, item, execution);
  const turn = `t-${execution.execution_id}`;
  const harness = must(bridge.harnesses[execution.harness], `unknown harness ${execution.harness}`);
  if ((await bridge.runtime.turnState(sandbox, turn)).state === "missing") {
    const sha = execution.expected_head ?? "";
    const head = isGithubRepo(bridge.config, item.repo)
      ? await bridge.runtime.checkout(sandbox, item.repo, sha)
      : await must(bridge.runtime.checkoutBundle?.bind(bridge.runtime), "sandbox cannot receive Git bundles")(
          sandbox,
          sha,
          await must(bridge.publisher.bundle?.bind(bridge.publisher), "repository cannot export Git bundles")(
            item.repo,
            sha,
          ),
        );
    if (head !== execution.expected_head) {
      await infra(
        bridge,
        item,
        execution,
        `checkout is at ${head.slice(0, 12)}, expected ${(execution.expected_head ?? "").slice(0, 12)}`,
      );
      return;
    }
    for (const [path, data] of Object.entries(harness.files(execution.model))) {
      await bridge.runtime.putFile(sandbox, path, data);
    }
    for (const [name, data] of files) await bridge.runtime.putFile(sandbox, `${IN_DIR}/${name}`, data);
    for (const [name, data] of skillFiles) await bridge.runtime.putFile(sandbox, `${SKILLS_DIR}/${name}`, data);
    await bridge.runtime.putFile(sandbox, `${IN_DIR}/task.md`, encode(text));
    await bridge.runtime.startTurn(
      sandbox,
      turn,
      harness.argv(execution.model, execution.effort),
      execution.deadline - bridge.store.now(),
    );
  }
  await bridge.store.advance(execution.execution_id, "running", { turn_id: turn, started_at: bridge.store.now() });
  bridge.reader.follow(await bridge.store.getExecution(execution.execution_id));
}

async function watch(bridge: Bridge, item: Card, execution: Execution): Promise<void> {
  const sandbox = must(execution.sandbox, "sandbox missing");
  const turnId = must(execution.turn_id, "turn missing");
  const state = await bridge.runtime.turnState(sandbox, turnId);
  if (state.state === "missing") {
    await infra(bridge, item, execution, "the turn disappeared from the sandbox");
    return;
  }
  if (state.state === "running") {
    bridge.reader.follow(execution);
    return;
  }
  await bridge.store.advance(execution.execution_id, "collecting", { run_seconds: turnSeconds(state) });
  if (state.timed_out || state.exit_code) {
    const fresh = await bridge.store.getExecution(execution.execution_id);
    const events = await bridge.reader.finish(fresh);
    await recordUsage(bridge, execution, events);
    const why =
      (await failureText(bridge, execution, events)) ||
      (state.timed_out ? "timed out" : `the harness exited with ${state.exit_code}`);
    await infra(bridge, item, await bridge.store.getExecution(execution.execution_id), why);
    return;
  }
  await collect(bridge, item, await bridge.store.getExecution(execution.execution_id));
}

async function failureText(
  bridge: Bridge,
  execution: Execution,
  events: Record<string, unknown>[],
): Promise<string | null> {
  const harness = must(bridge.harnesses[execution.harness], `unknown harness ${execution.harness}`);
  const quota = harness.quota(events, bridge.store.now());
  if (quota) {
    await bridge.store.setQuota(execution.harness, quota.until, quota.reason);
    return QUOTA_PREFIX + quota.reason;
  }
  return harness.errorText(events);
}

async function recordUsage(
  bridge: Bridge,
  execution: Execution,
  events: Record<string, unknown>[],
): Promise<string | null> {
  const harness = must(bridge.harnesses[execution.harness], `unknown harness ${execution.harness}`);
  const usage = harness.usage(events, execution.model);
  await bridge.store.annotate(execution.execution_id, {
    model_effective: usage.model,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_read_input_tokens: usage.cache_read_input_tokens,
    cache_write_input_tokens: usage.cache_write_input_tokens,
    cache_write_1h_input_tokens: usage.cache_write_1h_input_tokens,
    reasoning_output_tokens: usage.reasoning_output_tokens,
    finish_reasons: JSON.stringify(usage.finish_reasons),
    cost_usd: usage.cost_usd,
  });
  return harness.finalText(events);
}

async function collect(bridge: Bridge, item: Card, execution: Execution): Promise<void> {
  must(execution.sandbox, "sandbox missing");
  must(execution.expected_head, "expected head missing");
  const events = await bridge.reader.finish(execution);
  const final = await recordUsage(bridge, execution, events);
  const current = await bridge.store.getExecution(execution.execution_id);
  if (current.model_effective && !modelsMatch(current.model, current.model_effective)) {
    await infra(bridge, item, current, `unexpected model ${current.model_effective} (expected ${current.model})`);
    return;
  }
  if (!final) {
    await infra(
      bridge,
      item,
      current,
      (await failureText(bridge, current, events)) || "the harness ended without a final message",
    );
    return;
  }
  let rules = null;
  if (isReview(current.stage)) {
    const [rubric, sha] = loadRubric(rubricOf(bridge, phaseOf(current.stage), item));
    rules = { categories: new Set(rubric.categories.map((category) => category.id)), rubric_sha256: sha };
  }
  let result: ProducerResult | ScoreResult;
  try {
    result = parseResult(final.slice(0, MAX_RESULT_BYTES * 2), await envelope(bridge, item, current), rules, true);
  } catch (exc) {
    if (exc instanceof ContractError) {
      await infra(bridge, item, current, `invalid result (${exc.code}): ${exc.message}`);
      return;
    }
    throw exc;
  }
  const head = current.expected_head ?? "";
  if (result.status !== "blocked" && result.observed_head_sha !== head) {
    await infra(
      bridge,
      item,
      current,
      `result observed ${result.observed_head_sha.slice(0, 12)}, expected ${head.slice(0, 12)}`,
    );
    return;
  }
  const artifacts = isReview(current.stage) ? [] : await readOutputs(bridge, item, current, result as ProducerResult);
  if (typeof artifacts === "string") {
    await infra(bridge, item, current, artifacts);
    return;
  }
  await accept(bridge, item, current, result, artifacts);
}

async function readOutputs(
  bridge: Bridge,
  item: Card,
  execution: Execution,
  result: ProducerResult,
): Promise<ReturnType<typeof newArtifact>[] | string> {
  const out = [];
  for (const output of result.outputs) {
    const limit = output.kind === "patch" ? MAX_PATCH_BYTES : MAX_TEXT_BYTES;
    let data: Uint8Array;
    try {
      data = await bridge.runtime.getFile(execution.sandbox ?? "", `${OUT_DIR}/${output.filename}`, limit);
    } catch (exc) {
      if (exc instanceof RuntimeRejected) return `output ${output.filename} could not be read: ${exc.message}`;
      throw exc;
    }
    if (output.kind !== "patch") {
      try {
        if (!new TextDecoder("utf-8", { fatal: true }).decode(data).trim()) return `output ${output.filename} is empty`;
      } catch {
        return `output ${output.filename} is not UTF-8`;
      }
    }
    out.push(newArtifact(item.card_id, execution.execution_id, output.kind, data));
  }
  return out;
}

async function accept(
  bridge: Bridge,
  item: Card,
  execution: Execution,
  result: ProducerResult | ScoreResult,
  artifacts: ReturnType<typeof newArtifact>[],
): Promise<void> {
  let fields: Partial<Record<ExecField, FieldValue>> = {};
  const reason = result.status === "blocked" ? result.prerequisite || "" : "";
  if (execution.stage === "build" && result.status === "succeeded") {
    const patch = must(
      artifacts.find((artifact) => artifact.kind === "patch"),
      "patch missing",
    );
    fields = await pushCandidate(bridge, item, execution, patch);
  }
  const receipt: Receipt = {
    receipt_id: hexId("r"),
    execution_id: execution.execution_id,
    card_id: item.card_id,
    stage: execution.stage,
    generation: execution.generation,
    status: result.status,
    inputs: execution.inputs,
    artifact_refs: artifacts.map((artifact) => ({
      kind: artifact.kind,
      id: artifact.artifact_id,
      sha256: artifact.sha256,
    })),
    head_sha: execution.expected_head,
    result_json: JSON.stringify(result),
    created_at: 0,
    invalidated_at: null,
  };
  const scores =
    "categories" in result
      ? Object.entries(result.categories).map(([category, value]) => ({
          category,
          score: value.score,
          evidence: value.evidence,
        }))
      : [];
  if (reason) fields.reason = reason;
  const bundle = ((await agentOf(bridge, execution))?.skills ?? []).map((skill) => `${skill.plugin}:${skill.name}`);
  const skills = normalizeSkillsUsed(result.skills_used, bundle);
  fields.skills_used = JSON.stringify(skills.used);
  if (skills.unknown.length > 0)
    await logExecution(bridge, "warn", "execution.skills_unknown", execution, { skills: skills.unknown.join(", ") });
  await bridge.store.accept(execution.execution_id, receipt, artifacts, scores, [], null, fields);
  bridge.accepted += 1;
  await logExecution(bridge, "info", "execution.accepted", execution, { result_status: result.status });
  await upsertRoundComment(bridge, await work(bridge, item.card_id));
}

async function pushCandidate(
  bridge: Bridge,
  item: Card,
  execution: Execution,
  patch: ReturnType<typeof newArtifact>,
): Promise<Partial<Record<ExecField, FieldValue>>> {
  const expected = must(execution.expected_head, "expected head missing");
  const branch = `patrol/cand/${item.issue_source === "native" ? item.card_id : item.issue_number}-g${execution.generation}-a${execution.attempt}-${execution.slot}`;
  try {
    const push = await withRepo(bridge, item.repo, () =>
      bridge.publisher.pushCandidate({
        card_id: item.card_id,
        execution_id: execution.execution_id,
        repo: item.repo,
        branch,
        base: expected,
        title: `Patrol: issue #${item.issue_number} candidate ${execution.slot}`,
        patch: patch.data,
        policy: { scope: item.scope.length > 0 ? item.scope : ["**"], allow_protected: item.allow_protected },
      }),
    );
    return {
      candidate_branch: push.branch,
      candidate_sha: push.commit_sha,
      tree_hash: push.tree_sha,
      checks_state: "pending",
    };
  } catch (exc) {
    if (exc instanceof PatchRejected) return { reason: `patch rejected: ${exc.message}`, checks_state: "failure" };
    if (exc instanceof PublishConflict) throw new RuntimeDown(`candidate push: ${exc.message}`);
    throw exc;
  }
}

async function envelope(bridge: Bridge, item: Card, execution: Execution): Promise<TaskEnvelope> {
  const snapshot = must(item.issue_snapshot_hash, "snapshot missing");
  const base = must(item.base_sha, "base sha missing");
  const expected = must(execution.expected_head, "expected head missing");
  let feedback = item.feedback.filter((line) => !line.trim().startsWith("fix-slot:"));
  if (isReview(execution.stage)) feedback = withoutFixFeedback(feedback);
  if (!isReview(execution.stage) && execution.attempt > 1) {
    const previous = await bridge.store.selection(
      item.card_id,
      execution.generation,
      phaseOf(execution.stage),
      execution.attempt - 1,
    );
    if (previous) feedback = [...feedback, ...(previous.feedback[execution.slot] ?? [])];
  }
  const agent = agentFor(bridge, execution.stage, execution.slot, item);
  return {
    schema_version: 1,
    execution_id: execution.execution_id,
    card_id: item.card_id,
    generation: execution.generation,
    stage: execution.stage,
    attempt: execution.attempt,
    candidate: execution.slot as TaskEnvelope["candidate"],
    issue: { number: Math.abs(item.issue_number), snapshot_sha256: snapshot },
    repository: { base_sha: base, expected_head_sha: expected },
    profile: { name: (await agent).id, sha256: execution.profile_hash },
    inputs: execution.inputs,
    feedback,
    limits: { deadline_seconds: execution.deadline - execution.created_at },
  };
}

/** The sources `/fix` writes: the operator, the reviewer, and the two review providers. */
const FIX_ITEM = /^- \[(operator|reviewer|open-code-review|codex-github)\]( at .+?)?: /;

/** A review stage never sees `/fix` feedback: not the header, not the `fix-slot:` lines, not the items. */
export function withoutFixFeedback(feedback: readonly string[]): string[] {
  return feedback.filter(
    (line) =>
      !line.startsWith("Review comments on the pull request.") &&
      !line.trim().startsWith("fix-slot:") &&
      !FIX_ITEM.test(line),
  );
}

async function taskFiles(
  bridge: Bridge,
  item: Card,
  execution: Execution,
): Promise<[string, [string, Uint8Array][], [string, Uint8Array][]]> {
  const artifacts = await Promise.all(execution.inputs.map((ref) => bridge.store.getArtifact(ref.id)));
  const files = artifacts.map(
    (artifact) =>
      [must(FILENAMES[artifact.kind], `unknown input ${artifact.kind}`), artifact.data] as [string, Uint8Array],
  );
  const rubric = isReview(execution.stage)
    ? rubricPrompt(loadRubric(rubricOf(bridge, phaseOf(execution.stage), item))[0])
    : null;
  const agent = must(await agentOf(bridge, execution, item), "profile missing");
  return [
    taskText(
      agent,
      await envelope(bridge, item, execution),
      files.map(([name, data]) => [name, sha256Hex(data)]),
      rubric,
    ),
    files,
    bundleFiles(agent),
  ];
}

export async function infra(bridge: Bridge, item: Card, execution: Execution, reason: string): Promise<void> {
  const clean = redact(reason);
  await bridge.reader.stop(execution.execution_id);
  if (await stopTurn(bridge, execution)) {
    await bridge.store.finish(execution.execution_id, "failed", clean);
    await logExecution(bridge, "warn", "execution.failed", execution, { reason: clean });
    await rememberProblem(bridge, item.card_id, execution.execution_id, classify(clean), clean);
    await upsertRoundComment(bridge, await work(bridge, item.card_id));
  } else {
    await finishItem(
      bridge,
      item,
      execution,
      "uncertain",
      `${clean}; the sandbox could not be confirmed as stopped, use /retry`,
    );
  }
}

async function stopTurn(bridge: Bridge, execution: Execution): Promise<boolean> {
  if (!execution.sandbox) return true;
  try {
    return execution.turn_id ? await bridge.runtime.stopTurn(execution.sandbox, execution.turn_id) : true;
  } catch (exc) {
    if (exc instanceof RuntimeRejected) return true;
    throw exc;
  }
}

export async function stopExecution(bridge: Bridge, execution: Execution, why: string): Promise<boolean> {
  await bridge.reader.stop(execution.execution_id);
  if (execution.state === "creating" && execution.sandbox) {
    const status = await bridge.runtime.status(execution.sandbox);
    if (status !== "missing" && status !== "failed") await bridge.runtime.delete(execution.sandbox);
  }
  if (!(await stopTurn(bridge, execution))) {
    if (execution.state !== "uncertain") {
      await bridge.store.finish(execution.execution_id, "uncertain", why);
      logExecution(bridge, "warn", "execution.uncertain", execution, { reason: why });
    }
    return false;
  }
  await bridge.store.finish(execution.execution_id, "cancelled", why);
  logExecution(bridge, "info", "execution.cancelled", execution, { reason: why });
  return true;
}

export async function stopActive(bridge: Bridge, cardId: string, why: string): Promise<boolean> {
  let ok = true;
  for (const execution of await bridge.store.activeFor(cardId))
    ok = (await stopExecution(bridge, execution, why)) && ok;
  return ok;
}

export async function release(bridge: Bridge, execution: Execution): Promise<void> {
  const sandbox = must(execution.sandbox, "sandbox missing");
  if (execution.trace_artifact_id == null) {
    const parts: Record<string, string> = {};
    if (execution.turn_id) {
      for (const name of ["events.jsonl", "stderr.log"]) {
        try {
          parts[name] = artifactText(
            await bridge.runtime.getFile(sandbox, `${RUN_DIR}/${execution.turn_id}/${name}`, 64 * 1024 * 1024),
          );
        } catch (exc) {
          if (exc instanceof RuntimeRejected) parts[name] = `unavailable: ${exc.message}`;
          else throw exc;
        }
      }
    }
    const art = newArtifact(execution.card_id, execution.execution_id, "trace", encode(redact(JSON.stringify(parts))));
    await bridge.store.putArtifact(art);
    await bridge.store.annotate(execution.execution_id, { trace_artifact_id: art.artifact_id });
  }
  await bridge.runtime.delete(sandbox);
  await bridge.store.annotate(execution.execution_id, { released_at: bridge.store.now() });
}
