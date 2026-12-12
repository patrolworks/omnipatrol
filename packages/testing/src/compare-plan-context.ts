import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "@omnipatrol/config";
import { loadRubric, loadScoreReceipt } from "@omnipatrol/kernel";
import { SQL } from "bun";
import { parse, stringify } from "yaml";
import { assemble } from "../../host/src/cli.ts";
import type { Issues } from "../../host/src/forge/ports.ts";
import { Reconciler } from "../../host/src/reconcile/loop.ts";
import { approve } from "../../host/src/reconcile/operator.ts";
import { openReadonly } from "../../host/src/store/readonly.ts";
import type { Card } from "../../host/src/store/rows.ts";
import { openStoreAt } from "./db.ts";

const usage = "bun run compare:plan-context --real <test-config.yaml> <seed-postgres-url> <9|21> <new-output-dir>";

function frozenIssue(seed: Card): Issues {
  return {
    botLogin: () => "patrol",
    get: async (repo, number) =>
      repo === seed.repo && number === seed.issue_number
        ? { title: seed.title, body: seed.body, open: true, labels: [], updated_at: new Date(0).toISOString() }
        : null,
    listComments: async () => [],
    commentedSince: async () => [],
    permission: async () => "none",
    upsertComment: async () => 0,
    setOperationalLabel: async () => {},
    close: async () => {},
  };
}

async function trial(seed: Card, selection: string, configPath: string, dbUrl: string) {
  const config = loadConfig(configPath);
  const store = openStoreAt(dbUrl);
  const unlock = await store.acquire("Plan context comparison");
  try {
    await store.migrate();
    const app = await assemble(config, store);
    const bridge = new Reconciler(
      config,
      store,
      { issues: frozenIssue(seed), code: app.code, mirror: null },
      app.runtime,
      app.reconciler.publisher,
      undefined,
      undefined,
      null,
      undefined,
      app.reconciler.codeContext,
    );
    const started = performance.now();
    let decisionMs = 0;
    try {
      if ((await approve(bridge, seed, selection)) !== "approved") throw new Error("Seed Spec is not approved");
      for (;;) {
        const tick = await bridge.tick();
        const card = await store.getCard(seed.card_id);
        if (card?.state === "awaiting_approval" || card?.state === "blocked") {
          decisionMs = Math.round(performance.now() - started);
          break;
        }
        if (performance.now() - started > 2 * 60 * 60 * 1000) throw new Error("Trial exceeded two hours");
        if (!card || tick.errors.length) throw new Error("Trial tick failed. Inspect the isolated database.");
        await Bun.sleep(config.runtime.poll_seconds * 1000);
      }
    } catch (error) {
      for (const exec of await store.executions(seed.card_id)) {
        if (exec.sandbox && exec.released_at == null) {
          try {
            await app.runtime.delete(exec.sandbox);
          } catch {
            console.error(`Could not release trial sandbox ${exec.sandbox}`);
          }
        }
      }
      throw error;
    } finally {
      await bridge.reader.close();
      await app.close?.();
    }
    const executions = (await store.executions(seed.card_id)).filter(
      (exec) => exec.stage === "plan" || exec.stage === "plan-review",
    );
    const attemptNumbers = [...new Set(executions.map(({ attempt }) => attempt))];
    const first = await store.selection(seed.card_id, seed.generation, "Plan", 1);
    const card = await store.getCard(seed.card_id);
    const decisions = await Promise.all(
      attemptNumbers.map(async (attempt) => {
        const choice = await store.selection(seed.card_id, seed.generation, "Plan", attempt);
        const coverage = (
          await Promise.all(
            executions
              .filter((exec) => exec.stage === "plan-review" && exec.attempt === attempt)
              .map(async (exec) => {
                const receipt = await store.receiptOf(exec.execution_id);
                if (!receipt) return [];
                const review = loadScoreReceipt(receipt.result_json);
                return [
                  { slot: exec.slot, findings: review.findings.filter(({ category }) => category === "coverage") },
                ];
              }),
          )
        ).flat();
        return {
          attempt,
          approved: Boolean(choice?.winner_execution_id),
          rubricSha256: choice?.rubric_sha256 ?? null,
          reasons: choice?.reasons ?? {},
          coverage,
        };
      }),
    );
    const pending = executions.filter((exec) => exec.sandbox && exec.released_at == null);
    if (pending.length) throw new Error("Trial sandbox cleanup is pending. Inspect the isolated database.");
    const context = (await store.q.all(
      `SELECT p.attempt, p.commit_sha AS "commitSha", p.outcome, a.sha256
       FROM step_contexts p LEFT JOIN artifacts a ON a.id = p.artifact_id
       WHERE p.card_id = ? AND p.generation = ? AND p.kind IN ('codebase', 'repo') ORDER BY p.attempt`,
      seed.card_id,
      seed.generation,
    )) as {
      attempt: number;
      commitSha: string;
      outcome: string;
      sha256: string | null;
    }[];
    return {
      enabled: config.contextEnabled(seed.repo),
      commitSha: seed.base_sha,
      context,
      approvedFirstAttempt: Boolean(first?.winner_execution_id),
      finalState: card?.state,
      attempts: attemptNumbers.length,
      decisions,
      executions: executions.map(
        ({ stage, slot, attempt, infra_retry, harness, model, model_effective, input_tokens, expected_head }) => ({
          stage,
          slot,
          attempt,
          infra_retry,
          harness,
          model,
          model_effective,
          input_tokens,
          expected_head,
        }),
      ),
      inputTokens: executions.reduce((sum, { input_tokens }) => sum + input_tokens, 0),
      decisionMs,
    };
  } finally {
    await unlock();
    await store.close();
  }
}

function cloneUrl(seedUrl: string, name: string): string {
  const parsed = new URL(seedUrl);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

async function cloneDatabase(seedUrl: string, name: string): Promise<string> {
  const source = new URL(seedUrl);
  const seedDb = source.pathname.replace(/^\//, "");
  source.pathname = "/postgres";
  const admin = new SQL(source.toString());
  try {
    await admin.unsafe(`CREATE DATABASE "${name}" WITH TEMPLATE "${seedDb}"`);
  } finally {
    await admin.end();
  }
  return cloneUrl(seedUrl, name);
}

if (process.argv.includes("--help")) {
  console.log(usage);
  process.exit(0);
}
const [flag, configArg, seedArg, issue, outArg] = process.argv.slice(2);
if (flag !== "--real" || !configArg || !seedArg || !issue || !["9", "21"].includes(issue) || !outArg) {
  throw new Error(usage);
}
const configPath = resolve(configArg);
const base = loadConfig(configPath);
const raw = parse(readFileSync(configPath, "utf8"));
const output = resolve(outArg);
if (existsSync(output)) throw new Error("Use a new output directory for every comparison");
const source = await openReadonly(seedArg);
const cards = await source.cards();
const [seed] = cards;
const seedWorkflow = base.workflowOf(seed?.workflow || null);
const spec = seed && (await source.winner(seed.card_id, "Spec"));
if (
  !base.openshell.gateway ||
  seedWorkflow.handoff !== "manual" ||
  seedWorkflow.enabled_through !== "Plan" ||
  base.tracepatrol
) {
  await source.close();
  throw new Error("Use a dedicated test gateway, manual handoff through Plan, and disable memory and telemetry");
}
const seedExecutions = seed ? await source.executions(seed.card_id) : [];
const pendingReqs = await source.pendingRequests();
const quotas = await source.activeQuotas();
if (
  !seed ||
  cards.length !== 1 ||
  Math.abs(seed.issue_number) !== Number(issue) ||
  seed.state !== "awaiting_approval" ||
  seed.accepted_stage !== "Spec" ||
  !seed.base_sha ||
  !seed.issue_artifact_id ||
  !spec?.winner_execution_id ||
  !base.repositories.includes(seed.repo) ||
  base.contextpatrol?.repositories.includes(seed.repo) ||
  (await source.active()).length ||
  seedExecutions.some((exec) => exec.stage.startsWith("plan") || (exec.sandbox && exec.released_at == null)) ||
  pendingReqs.length ||
  Object.keys(quotas).length
) {
  await source.close();
  throw new Error(
    "Use an isolated one-card database with a decided Spec, released sandboxes and no Plan history or pending requests. Use the global context toggle.",
  );
}
const specArtifact = (await source.artifactsOf(spec.winner_execution_id)).find(({ kind }) => kind === "spec");
await source.close();
if (!specArtifact) {
  throw new Error("Seed is missing the approved Spec artifact");
}
const runId = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const dbs: { state: string; dbUrl: string; enabled: boolean }[] = [];
mkdirSync(output, { mode: 0o700 });
for (const enabled of [false, true]) {
  const state = join(output, enabled ? "on" : "off");
  mkdirSync(state, { mode: 0o700 });
  const dbUrl = await cloneDatabase(seedArg, `patrol_compare_${runId}_${enabled ? "on" : "off"}`);
  dbs.push({ state, dbUrl, enabled });
}
const planStage = seedWorkflow.stage("Plan");
const [rubric, rubricSha256] = loadRubric(base.path(planStage.rubric));
const plan = {
  candidates: planStage.candidates.map((agent) => agent.label),
  reviewer: planStage.reviewer.label,
  reviewerFallback: planStage.reviewer_fallback?.label ?? null,
  rubric: rubric.stage,
  rubricSha256,
};
const trials = [];
for (const { state, dbUrl, enabled } of dbs) {
  const trialConfig = join(dirname(configPath), `.context-comparison-${crypto.randomUUID()}.yaml`);
  writeFileSync(
    trialConfig,
    stringify({
      ...raw,
      runtime: { ...raw.runtime, state_dir: state },
      contextpatrol: enabled
        ? {
            url: "http://127.0.0.1:9/mcp",
            ...(typeof raw.contextpatrol === "object" && raw.contextpatrol ? raw.contextpatrol : {}),
            repositories: [seed.repo],
          }
        : undefined,
    }),
    { mode: 0o600, flag: "wx" },
  );
  try {
    const measured = await trial(seed, spec.selection_id, trialConfig, dbUrl);
    trials.push(measured);
    writeFileSync(join(state, "result.json"), JSON.stringify(measured, null, 2), { mode: 0o600 });
  } finally {
    unlinkSync(trialConfig);
  }
}
const identities = new Map<string, Set<string>>();
for (const trial of trials) {
  for (const execution of trial.executions) {
    const key = `${execution.stage}:${execution.slot}`;
    const observed = identities.get(key) ?? new Set<string>();
    observed.add(JSON.stringify([execution.harness, execution.model, execution.model_effective ?? execution.model]));
    identities.set(key, observed);
  }
}
const sameModels = [...identities.values()].every((observed) => observed.size === 1);
const valid =
  sameModels &&
  trials.every(
    (trial) =>
      trial.executions.every((exec) => exec.expected_head === seed.base_sha) &&
      trial.decisions.every((decision) => decision.rubricSha256 == null || decision.rubricSha256 === rubricSha256),
  ) &&
  trials[1]?.context.some(({ attempt }) => attempt === 1) === true &&
  trials[1].context.every(({ outcome }) => outcome === "ready");
const report = {
  valid,
  issue: `${seed.repo}#${issue}`,
  commitSha: seed.base_sha,
  specSha256: specArtifact.sha256,
  plan,
  trials,
};
const reportPath = join(output, "comparison.json");
writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(reportPath);
