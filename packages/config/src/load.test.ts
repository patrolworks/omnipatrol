import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadConfig } from "./load.ts";

const ROOT = join(import.meta.dir, "../../..");
const local = { kind: "local", path: "./app", branch: "main", checks: { test: ["npm", "test"] } };

function fileFor(raw: object): string {
  const dir = mkdtempSync(join(tmpdir(), "patrol-config-"));
  for (const named of ["deployment/host-image/policy.yaml", "rubrics", "plugins"])
    cpSync(join(ROOT, named), join(dir, named), { recursive: true });
  writeFileSync(join(dir, "omnipatrol.yaml"), stringify(raw));
  return join(dir, "omnipatrol.yaml");
}

function load(raw: object) {
  return loadConfig(fileFor(raw));
}

function agent(ref: string, harness: string, contexts?: string[]) {
  return { agent: ref, harness, model: "m", ...(contexts ? { contexts } : {}) };
}

type AgentDraft = {
  agent: string;
  harness: string;
  model: string;
  contexts?: string[];
  memory?: boolean;
  context?: boolean;
};

type StageDraft = {
  candidates: AgentDraft[];
  reviewer: AgentDraft;
  reviewer_fallback?: AgentDraft | null;
  rubric: string;
};

type WorkflowDraft = {
  default?: boolean;
  description?: string;
  handoff?: "automatic" | "manual";
  max_review_attempts?: number;
  max_infra_retries?: number;
  enabled_through?: "Spec" | "Plan" | "Build";
  stages: Record<string, StageDraft>;
};

/** The `fast` workflow of a draft: a test edits one slot and loads the file. */
function fast(raw: FileDraft): WorkflowDraft {
  const workflow = raw.workflows.fast;
  if (!workflow) throw new Error("the draft has no fast workflow");
  return workflow;
}

/** The default workflow of a draft, with its Spec stage: a test edits one slot and loads the file. */
function spec(raw: FileDraft): { candidates: AgentDraft[] } {
  const stage = raw.workflows.default?.stages.Spec;
  if (!stage) throw new Error("the draft has no default workflow with a Spec stage");
  return stage;
}

type FileDraft = {
  version: number;
  openshell: { image: string; policy: string };
  workflows: Record<string, WorkflowDraft>;
  workflow_limits?: Record<string, number>;
  runtime: { instance: string; state_dir: string };
  repos: Record<string, { backend: typeof local; review?: string[]; disable_contexts?: string[] }>;
  contextpatrol?: unknown;
};

function defaultStages(planReviewerContexts?: string[]): Record<string, StageDraft> {
  return {
    Spec: {
      candidates: [agent("patrol-workflow:analyst", "pi"), agent("patrol-workflow:architect", "claude")],
      reviewer: agent("patrol-workflow:spec-reviewer", "codex"),
      rubric: "rubrics/spec.yaml",
    },
    Plan: {
      candidates: [
        agent("patrol-workflow:architect", "claude", ["memory", "codebase"]),
        agent("patrol-workflow:architect", "pi", ["codebase"]),
      ],
      reviewer: agent("patrol-workflow:architecture-reviewer", "codex", planReviewerContexts),
      rubric: "rubrics/plan.yaml",
    },
    Build: {
      candidates: [agent("patrol-workflow:developer", "opencode"), agent("patrol-workflow:developer", "claude")],
      reviewer: agent("patrol-workflow:code-reviewer", "codex"),
      rubric: "rubrics/build.yaml",
    },
  };
}

function fastStages(): Record<string, StageDraft> {
  return {
    Spec: {
      candidates: [agent("patrol-workflow:analyst", "claude")],
      reviewer: agent("patrol-workflow:spec-reviewer", "codex"),
      rubric: "rubrics/spec.yaml",
    },
    Plan: {
      candidates: [agent("patrol-workflow:architect", "claude", ["codebase", "memory"])],
      reviewer: agent("patrol-workflow:architecture-reviewer", "codex"),
      rubric: "rubrics/plan.yaml",
    },
    Build: {
      candidates: [agent("patrol-workflow:developer", "claude", ["codebase"])],
      reviewer: agent("patrol-workflow:code-reviewer", "codex", ["impact"]),
      rubric: "rubrics/build.yaml",
    },
  };
}

/** A v1 file: one local repository, no integration section. */
function file(patch: Record<string, unknown> = {}, planReviewerContexts?: string[]): FileDraft {
  return {
    version: 1,
    openshell: { image: "img", policy: "deployment/host-image/policy.yaml" },
    workflows: {
      default: {
        default: true,
        description: "Two candidates per phase.",
        stages: defaultStages(planReviewerContexts),
      },
      fast: {
        description: "One candidate per phase.",
        stages: fastStages(),
      },
    },
    runtime: { instance: "example-host", state_dir: "~/.local/state/patrol-test" },
    repos: { "acme/app": { backend: local }, "acme/other": { backend: { ...local, path: "./other" } } },
    ...patch,
  } as FileDraft;
}

test("a local-only file loads without github, tracepatrol or contextpatrol", async () => {
  const config = load(file());
  expect(config.repositories).toEqual(["acme/app", "acme/other"]);
  expect(config.backend("acme/app").kind).toBe("local");
  expect(config.instance).toBe("example-host");
  expect(config.tracepatrol).toBeNull();
  expect(config.contextpatrol).toBeNull();
  expect(config.openCodeReview).toBeNull();
  expect(config.codexReview.bot_login).toBe("chatgpt-codex-connector[bot]");
  expect(config.github.project).toBeUndefined();
});

test("codex-github on a non-github repository is refused", async () => {
  const raw = file();
  raw.repos["acme/app"] = { backend: local, review: ["codex-github"] };
  expect(() => load(raw)).toThrow("codex-github review needs the github backend: acme/app");
});

test("open-code-review needs its section", async () => {
  const raw = file();
  raw.repos["acme/app"] = { backend: local, review: ["open-code-review"] };
  expect(() => load(raw)).toThrow("open-code-review review needs the open_code_review section: acme/app");
});

test("memory is refused on a reviewer", async () => {
  expect(() => load(file({}, ["memory"]))).toThrow("reviewers never receive memory: plan-review A");
});

test("impact only on the build reviewer", async () => {
  expect(() => load(file({}, ["impact"]))).toThrow("impact is only for the build reviewer: plan-review A");
});

test("instance must be a short slug", async () => {
  const raw = file();
  raw.runtime = { ...raw.runtime, instance: "Mac" };
  expect(() => load(raw)).toThrow(/runtime\.instance/);
});

test("an agent flag that is not in the schema is an unknown key", async () => {
  const raw = file();
  const [first] = spec(raw).candidates;
  if (!first) throw new Error("the draft has no first candidate");
  spec(raw).candidates[0] = { ...first, memory: false, context: true };
  expect(() => load(raw)).toThrow(/memory|context/);
});

test("a repository in contextpatrol.repositories must be configured", async () => {
  expect(() =>
    load(
      file({
        contextpatrol: { url: "http://127.0.0.1:9", repositories: ["x/y"] },
      }),
    ),
  ).toThrow("contextpatrol repository not configured: x/y");
});

test("disable_contexts removes those kinds for every agent of that repository only", async () => {
  const raw = file();
  raw.repos["acme/app"] = { backend: local, disable_contexts: ["memory"] };
  const config = load(raw);
  const agentRef = config.workflowOf().stage("plan").agent("plan", "A");
  expect(config.contextsFor("acme/app", agentRef)).toEqual(["codebase"]);
  expect(config.contextsFor("acme/other", agentRef)).toEqual(["memory", "codebase"]);
});

test("the example file loads with a TypeScript repository and a Python repository", async () => {
  const config = loadConfig(join(ROOT, "omnipatrol.example.yaml"));
  expect(config.repositories).toEqual(["acme/web", "acme/api"]);
  const web = config.backend("acme/web");
  const api = config.backend("acme/api");
  expect(web.kind).toBe("local");
  expect(api.kind).toBe("local");
  if (web.kind === "local") expect(web.checks.test).toEqual(["npm", "test"]);
  if (api.kind === "local") expect(api.checks.test).toEqual(["python3", "-m", "pytest"]);
  expect(config.defaultWorkflow).toBe("default");
  expect(Object.keys(config.workflows)).toEqual(["default", "fast"]);
  expect(config.workflowOf("default").stage("plan").agent("plan", "A").contexts).toEqual(["codebase", "memory"]);
  expect(config.workflowOf("default").stage("plan").agent("plan", "B").contexts).toEqual(["codebase"]);
  expect(config.workflowOf("default").stage("build").reviewer.contexts).toEqual(["impact"]);
  expect(config.workflowOf("fast").stage("spec").slots).toEqual(["A"]);
  expect(config.workflowOf("fast").stage("plan").slots).toEqual(["A"]);
  expect(config.workflowOf("fast").stage("build").slots).toEqual(["A"]);
  expect(config.tracepatrol).toBeNull();
  expect(config.contextpatrol).toBeNull();
});

test("a slot names its agent as plugin:agent", async () => {
  const config = load(file());
  expect(config.workflowOf().stage("spec").agent("spec", "A").agent).toBe("patrol-workflow:analyst");
  expect(config.plugins).toEqual(["plugins/patrol-workflow"]);
});

test("profile: is refused", async () => {
  const raw = file();
  const [first] = spec(raw).candidates;
  if (!first) throw new Error("the draft has no first candidate");
  const slot: Record<string, unknown> = { ...first, profile: "agents/analyst" };
  delete slot.agent;
  spec(raw).candidates[0] = slot as unknown as AgentDraft;
  expect(() => load(raw)).toThrow("workflows.default.stages.Spec.A: profile is replaced by agent: <plugin>:<agent>");
});

test("an agent reference must be plugin:agent", async () => {
  const raw = file();
  const [first] = spec(raw).candidates;
  if (!first) throw new Error("the draft has no first candidate");
  first.agent = "analyst";
  expect(() => load(raw)).toThrow("expected <plugin>:<agent>");
});

test("workflows require a single default, valid names, all phases, and distinct reviewer harnesses", async () => {
  const none = file();
  const alone = none.workflows.default;
  if (!alone) throw new Error("the draft has no default workflow");
  alone.default = false;
  expect(() => load(none)).toThrow(/exactly one workflow must set default: true/);

  const two = file();
  fast(two).default = true;
  expect(() => load(two)).toThrow(/exactly one workflow must set default: true/);

  const badName = file();
  const named = badName.workflows.default;
  if (!named) throw new Error("the draft has no default workflow");
  badName.workflows = { Default_Bad: named };
  expect(() => load(badName)).toThrow(/invalid workflow name/);

  const missingPhase = file();
  delete fast(missingPhase).stages.Build;
  expect(() => load(missingPhase)).toThrow("stages missing: Build");

  const sameHarness = file();
  const sameStage = fast(sameHarness).stages.Spec;
  if (!sameStage) throw new Error("the draft has no Spec stage in fast");
  sameStage.reviewer.harness = "claude";
  expect(() => load(sameHarness)).toThrow(/also produces a candidate/);

  const single = { ...file(), workflow: { stages: defaultStages() } };
  expect(() => load(single)).toThrow(/workflow/);

  const base = load(file());
  const changedLimits = load(file({ workflow_limits: { codex: 9, claude: 1, opencode: 1, pi: 1, grok: 1, agy: 1 } }));
  expect(changedLimits.configHash).not.toBe(base.configHash);
  expect(() => base.workflowOf("missing")).toThrow("unknown workflow missing");
});

test("the database URL comes from the environment and an unknown key still fails", () => {
  const path = fileFor(file());
  expect(loadConfig(path, {}).databaseUrl).toBeNull();
  const url = "postgres://patrol:secret@127.0.0.1:5432/omnipatrol";
  expect(loadConfig(path, { PATROL_OMNIPATROL_DATABASE_URL: url }).databaseUrl).toBe(url);
  let message = "";
  try {
    loadConfig(path, { PATROL_OMNIPATROL_DATABASE_URL: "mysql://patrol@127.0.0.1/omnipatrol" });
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain("postgres");
  expect(message).not.toContain("secret");
  expect(() => loadConfig(fileFor({ ...file(), database: "postgres://x" }), {})).toThrow(/unknown|Unrecognized/i);
});
