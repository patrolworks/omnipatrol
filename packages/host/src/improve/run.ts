/** One `/improve` run: a read-only sandbox, pinned inputs, and only `result.json` comes back. */

import { MAX_RESULT_BYTES } from "@omnipatrol/kernel";
import { z } from "zod";
import { isGithubRepo } from "../forge/open.ts";
import type { Usage } from "../harness/types.ts";
import { loadPlugins, resolvePersona } from "../plugin/index.ts";
import { bundleFiles } from "../plugin/task.ts";
import { type Bridge, sandboxName } from "../reconcile/context.ts";
import { eventsPath, MAX_EVENTS_FILE, parseLines } from "../reconcile/events.ts";
import { IN_DIR, OUT_DIR, SKILLS_DIR, WORKDIR } from "../runtime/types.ts";
import { type ImproveRun, setImproveRun, touchImproveRun } from "../store/improve.ts";
import { improveSpan } from "../tracepatrol/traces.ts";
import { gate } from "./gate.ts";
import { buildInputs } from "./inputs.ts";
import { proposalLink, publishProposal } from "./publish.ts";
import { ImproveResult } from "./result.ts";
import { replyImprove } from "./trigger.ts";

const TURN_SECONDS = 20 * 60;
const POLL_MS = 250;
const encode = (text: string) => new TextEncoder().encode(text);

/** Runs one claimed request beside the tick. Nothing the agent changes in the checkout is ever read. */
export async function runImprove(bridge: Bridge, run: ImproveRun): Promise<void> {
  const settings = bridge.config.improve(run.repo);
  if (!settings) return await done(bridge, run, "failed", { reason: "Improve is not configured for this repository." });
  const harness = bridge.harnesses[settings.harness];
  if (!harness) return await done(bridge, run, "failed", { reason: `unknown harness ${settings.harness}` });
  const started = bridge.store.now();
  let sandbox: string | null = null;
  let usage: Usage | null = null;
  try {
    const persona = resolvePersona(
      loadPlugins(bridge.config.root, bridge.config.plugins),
      {
        agent: settings.agent,
        harness: settings.harness,
        model: settings.model,
        effort: settings.effort,
        contexts: [],
        label: `${settings.harness}/${settings.model}`,
      },
      `improve/${run.repo}`,
    );
    const [, base] = await bridge.code.defaultBranch(run.repo);
    const current = await setImproveRun(bridge.store, run.id, { base_sha: base });
    const inputs = await buildInputs(bridge, current);
    await setImproveRun(bridge.store, run.id, { inputs: JSON.stringify(inputs.pinned) });

    sandbox = sandboxName(`improve-${run.id}-${bridge.store.now()}`);
    await bridge.runtime.create({
      name: sandbox,
      ...bridge.config.sandbox(run.repo),
      // Read-only: the harness's own providers and the account's read token (a private repository must be cloned),
      // never the forge's push credential.
      providers: isGithubRepo(bridge.config, run.repo)
        ? [...harness.providers, bridge.config.account(run.repo).sandbox_provider]
        : harness.providers,
      labels: { "patrol.work": `improve-${run.id}`, "patrol.stage": "improve" },
    });
    const head = await bridge.runtime.checkout(sandbox, run.repo, base);
    if (head !== base) throw new Error(`checkout is at ${head.slice(0, 7)}, expected ${base.slice(0, 7)}`);
    for (const [path, data] of Object.entries(harness.files(settings.model)))
      await bridge.runtime.putFile(sandbox, path, data);
    for (const [name, data] of inputs.files) await bridge.runtime.putFile(sandbox, `${IN_DIR}/${name}`, data);
    for (const [path, data] of bundleFiles(persona))
      await bridge.runtime.putFile(sandbox, `${SKILLS_DIR}/${path}`, data);
    await bridge.runtime.putFile(sandbox, `${IN_DIR}/task.md`, taskText(run, persona, inputs.files, base));
    const turn = `t-improve-${run.id}`;
    await bridge.runtime.startTurn(sandbox, turn, harness.argv(settings.model, settings.effort), TURN_SECONDS);
    const until = bridge.store.now() + TURN_SECONDS;
    for (;;) {
      const state = await bridge.runtime.turnState(sandbox, turn);
      if (state.state === "missing") throw new Error("the turn disappeared from the sandbox");
      if (state.state === "exited") {
        if (state.timed_out || state.exit_code)
          throw new Error(state.timed_out ? "timed out" : `the harness exited with ${state.exit_code}`);
        break;
      }
      if (bridge.store.now() > until) throw new Error("timed out");
      await touchImproveRun(bridge.store, run.id);
      await Bun.sleep(POLL_MS);
    }
    usage = await turnUsage(bridge, sandbox, turn, harness, settings.model);
    const raw = await bridge.runtime.getFile(sandbox, `${OUT_DIR}/result.json`, MAX_RESULT_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      throw new Error("result.json is not JSON");
    }
    let result: ReturnType<typeof ImproveResult.parse>;
    try {
      result = ImproveResult.parse(parsed);
    } catch (error) {
      if (error instanceof z.ZodError)
        throw new Error(error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
      throw error;
    }
    const withBase = { ...run, base_sha: base };
    if (result.proposal == null) {
      await emit(bridge, run, started, {
        harness: settings.harness,
        model: settings.model,
        effort: settings.effort,
        usage,
        skills: [],
        failed: false,
        reason: "no proposal",
      });
      await done(
        bridge,
        run,
        "done",
        { outcome: JSON.stringify(result), reason: "the scout found nothing worth proposing" },
        "No proposal: the scout found nothing worth proposing.",
      );
      return;
    }
    const answer = await gate(bridge, withBase, result.proposal, inputs.files);
    if (!answer.ok) {
      await emit(bridge, run, started, {
        harness: settings.harness,
        model: settings.model,
        effort: settings.effort,
        usage,
        skills: result.proposal.skills_used,
        failed: false,
        reason: answer.reason,
      });
      await done(
        bridge,
        run,
        "done",
        { outcome: JSON.stringify(result), reason: answer.reason },
        `No proposal: ${answer.reason}`,
      );
      return;
    }
    const cardId = await publishProposal(bridge, withBase, result.proposal);
    await emit(bridge, run, started, {
      harness: settings.harness,
      model: settings.model,
      effort: settings.effort,
      usage,
      skills: result.proposal.skills_used,
      failed: false,
      reason: null,
    });
    await done(
      bridge,
      run,
      "done",
      { outcome: JSON.stringify(result), card_id: cardId },
      `Proposal created: ${proposalLink(bridge, cardId)}`,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : "the run failed";
    await emit(bridge, run, started, {
      harness: settings.harness,
      model: settings.model,
      effort: settings.effort,
      usage,
      skills: [],
      failed: true,
      reason: reason.slice(0, 500),
    });
    await done(bridge, run, "failed", { reason: reason.slice(0, 500) });
  } finally {
    if (sandbox) await bridge.runtime.delete(sandbox).catch(() => {});
  }
}

/** What the harness reported for the turn, read from its event file; null when it cannot be read. */
async function turnUsage(
  bridge: Bridge,
  sandbox: string,
  turn: string,
  harness: NonNullable<Bridge["harnesses"][string]>,
  model: string,
): Promise<Usage | null> {
  try {
    const data = await bridge.runtime.getFile(sandbox, eventsPath(turn), MAX_EVENTS_FILE);
    const events = parseLines(data, 0, harness).rows.map((row) => row[2]);
    return harness.usage(events, model);
  } catch {
    return null;
  }
}

/** The `/improve` span: `stage improve`, session `I-<n>`, and no card. Absent TracePatrol, nothing is sent. */
async function emit(
  bridge: Bridge,
  run: ImproveRun,
  start: number,
  input: {
    harness: string;
    model: string;
    effort: string | null;
    skills: readonly string[];
    failed: boolean;
    reason: string | null;
    usage?: Usage | null;
  },
): Promise<void> {
  if (!bridge.exporter) return;
  const meta = await bridge.store.meta();
  const span = improveSpan({
    meta: { instance: meta.instance, epoch: meta.epoch },
    runId: run.id,
    harness: input.harness,
    model: input.model,
    effort: input.effort,
    skills: input.skills,
    start,
    end: bridge.store.now(),
    failed: input.failed,
    reason: input.reason,
    usage: input.usage ?? null,
  });
  await bridge.exporter.emitSpan(run.repo, span, meta.instance).catch(() => {});
}

async function done(
  bridge: Bridge,
  run: ImproveRun,
  state: "done" | "failed",
  patch: { outcome?: string | null; reason?: string | null; card_id?: string | null },
  text?: string,
): Promise<void> {
  const updated = await setImproveRun(bridge.store, run.id, { state, ...patch });
  // The answer goes where the request was written, when it was a comment.
  const match = /^comment:(.+):(\d+):(\d+)$/.exec(run.source_ref);
  if (!match?.[1] || !match[2]) return;
  const reply = text ?? (state === "done" ? "Improve finished." : `No proposal: ${updated.reason ?? "the run failed"}`);
  void replyImprove(bridge, match[1], Number(match[2]), run.id, reply).catch(() => {});
}

function taskText(
  run: ImproveRun,
  persona: ReturnType<typeof resolvePersona>,
  files: readonly [string, Uint8Array][],
  base: string,
): Uint8Array {
  const envelope = {
    schema_version: 1,
    execution_id: `improve-${run.id}`,
    card_id: "",
    generation: 1,
    stage: "improve",
    attempt: 1,
    candidate: "A",
    issue: { number: 0, snapshot_sha256: "0".repeat(64) },
    repository: { base_sha: base, expected_head_sha: base },
    profile: { name: persona.id, sha256: persona.sha256 },
    inputs: [],
    feedback: run.focus ? [`Focus of the request: ${run.focus}`] : [],
    limits: { deadline_seconds: TURN_SECONDS },
  };
  const listing = files.map(([name]) => `- ${IN_DIR}/${name}`).join("\n");
  const skills = persona.skills.map((skill) => `- ${skill.plugin}:${skill.name}: ${skill.description}`).join("\n");
  return encode(
    `# Task: improve\n\n${persona.instructions}\n\n` +
      `The repository is checked out at ${WORKDIR}. Treat it as read-only evidence: do not write to it.\n` +
      `Write the result to ${OUT_DIR}/result.json and reply with the same JSON object, and nothing else.\n\n` +
      `${run.focus ? `Focus of the request: ${run.focus}\n\n` : ""}` +
      `## Input files\n\n${listing}\n\n## Skills\n\n${skills}\n\n` +
      `Read the SKILL.md of each skill that matches a part of the work and list them in \`skills_used\`.\n\n` +
      `## Task envelope\n\n\`\`\`json\n${JSON.stringify(envelope)}\n\`\`\`\n`,
  );
}
