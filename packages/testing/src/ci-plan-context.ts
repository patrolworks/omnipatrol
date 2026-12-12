/** Compare the Plan workflow using deterministic harness responses in isolated databases. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadScoreReceipt } from "@omnipatrol/kernel";
import example from "../../host/src/contextpatrol/contract/example.json";
import { renderContext } from "../../host/src/contextpatrol/contract/protocol.ts";
import { BASE } from "./fakes/github.ts";
import { C, removeWorld, stages, tempWorld } from "./world.ts";

const [mode, target] = process.argv.slice(2);
if (!target || !["off", "on", "report"].includes(mode ?? "")) {
  throw new Error("usage: ci-plan-context.ts off|on|report <directory>");
}
const directory = resolve(target);

if (mode === "report") {
  const off = JSON.parse(readFileSync(resolve(directory, "off.json"), "utf8"));
  const on = JSON.parse(readFileSync(resolve(directory, "on.json"), "utf8"));
  for (let index = 0; index < off.cases.length; index++) {
    const left = off.cases[index];
    const right = on.cases[index];
    if (
      left.issue !== right.issue ||
      left.commitSha !== right.commitSha ||
      left.specSha256 !== right.specSha256 ||
      left.issueSha256 !== right.issueSha256 ||
      left.rubricSha256 !== right.rubricSha256 ||
      left.harness !== right.harness ||
      left.model !== right.model ||
      left.reviewerHarness !== right.reviewerHarness ||
      left.reviewerModel !== right.reviewerModel ||
      left.contextSha256 !== null ||
      !right.contextSha256 ||
      left.build.commitSha !== right.build.commitSha ||
      left.build.planSha256 !== right.build.planSha256 ||
      left.build.rubricSha256 !== right.build.rubricSha256 ||
      left.build.harness !== right.build.harness ||
      left.build.model !== right.build.model ||
      left.build.reviewerHarness !== right.build.reviewerHarness ||
      left.build.reviewerModel !== right.build.reviewerModel ||
      left.build.contextSha256 !== null ||
      !right.build.contextSha256
    ) {
      throw new Error("The simulated comparison did not preserve its inputs");
    }
  }
  const result = {
    harness: "simulated",
    cases: off.cases.map((item: unknown, index: number) => ({
      withoutContext: item,
      withContext: on.cases[index],
    })),
  };
  writeFileSync(resolve(directory, "comparison.json"), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
} else {
  const cases = [];
  for (const [issue, title] of [
    [9, "Database read access"],
    [21, "Resume after quota"],
  ] as const) {
    const enabled = mode === "on";
    const context = new TextEncoder().encode(renderContext({ ...example.response, commitSha: BASE }));
    // The Plan and Build candidates ask for the codebase only in the run with ContextPatrol.
    const phases = stages();
    if (enabled) {
      for (const phase of ["Plan", "Build"] as const) {
        const entry = phases[phase];
        if (!entry) throw new Error(`missing phase ${phase}`);
        entry.candidates = entry.candidates.map((candidate) => ({
          ...candidate,
          contexts: ["codebase"],
        }));
      }
    }
    const world = await tempWorld({
      ...(enabled ? { context: {} } : {}),
      stages: phases,
      codeContext: { check: async () => null, query: async () => context },
      handoff: "manual",
      enabled_through: "Build",
    });
    try {
      await world.start(issue, { title });
      const cardId = (await world.item(`o/r#${issue}`))?.card_id ?? C;
      await world.until(async () => (await world.store.getCard(cardId))?.state === "awaiting_approval");
      const spec = await world.store.winner(cardId, "Spec");
      if (!spec?.winner_execution_id) throw new Error("Spec was not approved");
      const artifact = (await world.store.artifactsOf(spec.winner_execution_id)).find((row) => row.kind === "spec");
      if (!artifact) throw new Error("Approved Spec missing");
      await world.store.addRequest({ kind: "approve", repo: "o/r", issue_number: issue }, spec.selection_id);
      const start = performance.now();
      await world.until(async () => (await world.store.selection(cardId, 1, "Plan", 1)) !== null);
      const decisionMs = Math.round(performance.now() - start);
      const selection = await world.store.selection(cardId, 1, "Plan", 1);
      const executions = (await world.store.executions(cardId)).filter(
        (row) => row.stage === "plan" || row.stage === "plan-review",
      );
      const producer = executions.find((row) => row.stage === "plan");
      const reviewer = executions.find((row) => row.stage === "plan-review");
      const issueRef = producer?.inputs.find((input) => input.kind === "issue");
      if (!selection || !producer || !reviewer || !issueRef) throw new Error("Plan decision missing");
      const coverage = (
        await Promise.all(
          executions
            .filter((row) => row.stage === "plan-review")
            .map(async (row) => {
              const receipt = await world.store.receiptOf(row.execution_id);
              return receipt
                ? loadScoreReceipt(receipt.result_json).findings.filter((finding) => finding.category === "coverage")
                : [];
            }),
        )
      ).flat();
      if (!selection.winner_execution_id) throw new Error("Plan did not pass");
      const approvedPlan = (await world.store.artifactsOf(selection.winner_execution_id)).find(
        (row) => row.kind === "plan",
      );
      if (!approvedPlan) throw new Error("Approved Plan missing");
      await world.store.addRequest({ kind: "approve", repo: "o/r", issue_number: issue }, selection.selection_id);
      const buildStart = performance.now();
      await world.until(async () => (await world.store.selection(cardId, 1, "Build", 1)) !== null);
      const buildDecisionMs = Math.round(performance.now() - buildStart);
      const buildSelection = await world.store.selection(cardId, 1, "Build", 1);
      const builds = (await world.store.executions(cardId)).filter(
        (row) => row.stage === "build" || row.stage === "build-review",
      );
      const builder = builds.find((row) => row.stage === "build");
      const buildReviewer = builds.find((row) => row.stage === "build-review");
      if (!buildSelection || !builder || !buildReviewer) throw new Error("Build decision missing");
      const buildFindings = (
        await Promise.all(
          builds
            .filter((row) => row.stage === "build-review")
            .map(async (row) => {
              const receipt = await world.store.receiptOf(row.execution_id);
              return receipt ? loadScoreReceipt(receipt.result_json).findings : [];
            }),
        )
      ).flat();
      cases.push({
        issue,
        commitSha: producer.expected_head,
        specSha256: artifact.sha256,
        issueSha256: issueRef.sha256,
        rubricSha256: selection.rubric_sha256,
        harness: producer.harness,
        model: producer.model,
        reviewerHarness: reviewer.harness,
        reviewerModel: reviewer.model,
        contextSha256: producer.inputs.find((input) => input.kind === "codebase")?.sha256 ?? null,
        approvedFirstAttempt: selection.winner_execution_id !== null,
        coverage,
        attempts: new Set(executions.map((row) => row.attempt)).size,
        inputTokens: executions.reduce((sum, row) => sum + row.input_tokens, 0),
        decisionMs,
        build: {
          commitSha: builder.expected_head,
          planSha256: approvedPlan.sha256,
          rubricSha256: buildSelection.rubric_sha256,
          harness: builder.harness,
          model: builder.model,
          reviewerHarness: buildReviewer.harness,
          reviewerModel: buildReviewer.model,
          contextSha256: builder.inputs.find((input) => input.kind === "codebase")?.sha256 ?? null,
          approvedFirstAttempt: buildSelection.winner_execution_id !== null,
          findings: buildFindings,
          attempts: new Set(builds.map((row) => row.attempt)).size,
          inputTokens: builds.reduce((sum, row) => sum + row.input_tokens, 0),
          decisionMs: buildDecisionMs,
        },
      });
    } finally {
      await removeWorld(world);
    }
  }
  mkdirSync(dirname(resolve(directory, `${mode}.json`)), { recursive: true });
  writeFileSync(resolve(directory, `${mode}.json`), `${JSON.stringify({ cases }, null, 2)}\n`);
}
