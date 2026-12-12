import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { loadConfig } from "./load.ts";

const ROOT = join(import.meta.dir, "../../..");

/** The example configuration with a chosen `contexts` list on one stage's candidate and reviewer. */
function load(contexts: unknown, reviewerContexts?: unknown) {
  const raw = parse(readFileSync(join(ROOT, "omnipatrol.example.yaml"), "utf8")) as Record<string, unknown>;
  const workflows = raw.workflows as Record<
    string,
    { stages: Record<string, { candidates: Record<string, unknown>[]; reviewer: Record<string, unknown> }> }
  >;
  const wf = workflows.default;
  const planStage = wf?.stages.Plan;
  const firstCandidate = planStage?.candidates[0];
  if (!wf || !planStage || !firstCandidate) throw new Error("missing default workflow Plan stage");
  if (contexts === undefined) delete firstCandidate.contexts;
  else firstCandidate.contexts = contexts;
  if (reviewerContexts !== undefined) planStage.reviewer.contexts = reviewerContexts;
  const dir = mkdtempSync(join(tmpdir(), "patrol-config-"));
  for (const named of ["deployment/host-image/policy.yaml", "rubrics", "plugins"])
    cpSync(join(ROOT, named), join(dir, named), { recursive: true });
  writeFileSync(join(dir, "omnipatrol.yaml"), stringify(raw));
  return { dir, config: loadConfig(join(dir, "omnipatrol.yaml")) };
}

test("an explicit contexts list is kept on candidates and reviewers", async () => {
  const { config } = load(["memory", "repo"], ["codebase"]);
  const plan = config.workflowOf().stage("plan");
  expect(plan.agent("plan", "A").contexts).toEqual(["memory", "repo"]);
  expect(plan.agent("plan-review", "A").contexts).toEqual(["codebase"]);
});

test("an empty list means no context type, and omitting the list means none", async () => {
  const { config } = load([]);
  expect(config.workflowOf().stage("plan").agent("plan", "A").contexts).toEqual([]);
  const { config: omitted } = load(undefined);
  expect(omitted.workflowOf().stage("plan").agent("plan", "A").contexts).toEqual([]);
});

test("an unknown or repeated context type is refused", async () => {
  expect(() => load(["context"])).toThrow();
  expect(() => load(["repo", "repo"])).toThrow();
});
