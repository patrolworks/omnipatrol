import { expect, test } from "bun:test";
import {
  ContractError,
  canonicalJson,
  isReview,
  issueSnapshotHash,
  loadScoreReceipt,
  type ProducerResult,
  parseResult,
  phaseOf,
  type ReviewRules,
  type ScoreResult,
  type Stage,
  sha256Hex,
  type TaskEnvelope,
} from "./contracts.ts";

const H = "a".repeat(64);
const GIT = "b".repeat(40);
const INPUT = { kind: "spec", id: "a-spec-2", sha256: H };
const RULES: ReviewRules = { categories: new Set(["fit"]), rubric_sha256: H };

function task(stage: Stage = "plan", inputs: TaskEnvelope["inputs"] = [INPUT]): TaskEnvelope {
  return {
    schema_version: 1,
    execution_id: "e-001",
    card_id: "owner/repo#42",
    generation: 1,
    stage,
    attempt: 1,
    candidate: "A",
    issue: { number: 42, snapshot_sha256: H },
    repository: { base_sha: GIT, expected_head_sha: GIT },
    profile: { name: "architect", sha256: H },
    inputs,
    feedback: [],
    limits: { deadline_seconds: 1200 },
  };
}

function res(over: Record<string, unknown> = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    schema_version: 1,
    execution_id: "e-001",
    stage: "plan",
    status: "succeeded",
    summary: "Implementation plan ready for review",
    observed_head_sha: GIT,
    inputs: [INPUT],
    outputs: [{ kind: "plan", filename: "plan.md" }],
    scope: ["src/**"],
    ...over,
  };
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null));
}

function review(over: Record<string, unknown> = {}): Record<string, unknown> {
  return res({
    stage: "plan-review",
    status: "scored",
    outputs: [],
    scope: null,
    findings: [],
    candidate: "A",
    rubric_sha256: H,
    categories: { fit: { score: 4, evidence: "x" } },
    ...over,
  });
}

function parse(body: Record<string, unknown>, envelope = task(body.stage as Stage)): ProducerResult | ScoreResult {
  return parseResult(JSON.stringify(body), envelope, RULES);
}

test("spec examples validate", async () => {
  expect(parse(res()).status).toBe("succeeded");
  expect(parse(review()).status).toBe("scored");
});

for (const over of [{ execution_id: "e-002" }, { stage: "spec" }, { schema_version: 2 }]) {
  test(`rejects ${JSON.stringify(over)}`, async () => {
    expect(() => parseResult(JSON.stringify(res(over)), task("plan"))).toThrow(ContractError);
  });
}

test("input hash mismatch is rejected", async () => {
  expect(() => parse(res({ inputs: [{ ...INPUT, sha256: "c".repeat(64) }] }))).toThrow(ContractError);
  try {
    parse(res({ inputs: [{ ...INPUT, sha256: "c".repeat(64) }] }));
  } catch (error) {
    expect(error).toBeInstanceOf(ContractError);
    expect((error as ContractError).code).toBe("inputs");
  }
});

test("a missing input is rejected", async () => {
  expect(() => parse(res({ inputs: [] }))).toThrow(ContractError);
});

test("host metadata does not bypass stage, commit, or reviewer validation", async () => {
  const worker = { execution_id: undefined, inputs: undefined };
  const result = parseResult(JSON.stringify(res(worker)), task("plan"), null, true);
  expect(result.execution_id).toBe("e-001");
  expect(result.inputs).toEqual([INPUT]);
  expect(() => parseResult(JSON.stringify(res({ ...worker, stage: "spec" })), task("plan"), null, true)).toThrow();
  expect(() =>
    parseResult(JSON.stringify(res({ ...worker, observed_head_sha: "invalid" })), task("plan"), null, true),
  ).toThrow();
  expect(() =>
    parseResult(JSON.stringify(review({ ...worker, candidate: "B" })), task("plan-review"), RULES, true),
  ).toThrow();
  expect(() =>
    parseResult(JSON.stringify(review({ ...worker, rubric_sha256: "f".repeat(64) })), task("plan-review"), RULES, true),
  ).toThrow();
});

for (const body of [
  res({ status: "blocked", outputs: [], scope: null }),
  review({ status: "blocked", categories: {} }),
]) {
  test(`blocked requires a prerequisite (${body.stage})`, async () => {
    expect(() => parse(body)).toThrow(ContractError);
    expect(parse({ ...body, prerequisite: "need access" }).status).toBe("blocked");
  });
}

test("a producer cannot return scored", async () => {
  expect(() => parse(res({ status: "scored" }))).toThrow(ContractError);
});

test("a reviewer cannot return succeeded", async () => {
  expect(() => parse(review({ status: "succeeded" }))).toThrow(ContractError);
});

test("a plan requires a scope", async () => {
  expect(() => parse(res({ scope: [] }))).toThrow(ContractError);
});

test("succeeded requires the expected output", async () => {
  expect(() => parse(res({ outputs: [] }))).toThrow(ContractError);
  expect(() => parse(res({ outputs: [{ kind: "plan", filename: "../plan.md" }] }))).toThrow(ContractError);
});

test("build requires the patch and the report", async () => {
  const patch = { kind: "patch", filename: "changes.patch.txt" };
  const report = { kind: "build-report", filename: "build-report.md" };
  expect(parse(res({ stage: "build", scope: null, outputs: [patch, report] })).status).toBe("succeeded");
  for (const outputs of [[patch], [report], [patch, patch, report]]) {
    expect(() => parse(res({ stage: "build", scope: null, outputs }))).toThrow(ContractError);
  }
});

test("a fenced block is accepted and prose is rejected", async () => {
  const body = JSON.stringify(res());
  expect(parseResult(`\`\`\`json\n${body}\n\`\`\`\n`, task()).status).toBe("succeeded");
  for (const raw of [`Here it is: ${body}`, `${body}\nthanks`, `text\n\`\`\`json\n${body}\n\`\`\``, body + body]) {
    expect(() => parseResult(raw, task())).toThrow(ContractError);
  }
});

test("duplicate keys are rejected", async () => {
  const raw = `${JSON.stringify(res()).slice(0, -1)}, "status": "succeeded"}`;
  expect(() => parseResult(raw, task())).toThrow(ContractError);
});

test("an oversized result is rejected", async () => {
  try {
    parseResult(JSON.stringify(res({ summary: "x".repeat(300_000) })), task());
    throw new Error("expected size error");
  } catch (error) {
    expect(error).toBeInstanceOf(ContractError);
    expect((error as ContractError).code).toBe("size");
  }
});

test("an extra field is rejected", async () => {
  expect(() => parse({ ...res(), next_stage: "build" })).toThrow(ContractError);
});

test("snapshot hash normalizes crlf and a null body", async () => {
  expect(issueSnapshotHash("t", "a\r\nb")).toBe(issueSnapshotHash("t", "a\nb"));
  expect(issueSnapshotHash("t", null)).toBe(issueSnapshotHash("t", ""));
  expect(issueSnapshotHash("t", "a")).not.toBe(issueSnapshotHash("ta", ""));
});

test("canonical json is stable", async () => {
  expect(new TextDecoder().decode(canonicalJson({ b: 1, a: "é" }))).toBe('{"a":"é","b":1}');
  expect(sha256Hex(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("stage helpers", async () => {
  expect(phaseOf("plan-review")).toBe("Plan");
  expect(isReview("build-review")).toBe(true);
  expect(isReview("build")).toBe(false);
});

test("outputs are named files, not session file ids", async () => {
  expect(() => parse(res({ outputs: [{ kind: "plan", file_id: "f", filename: "plan.md" }] }))).toThrow(/file_id/);
});

const SCORE_SHA = "a".repeat(64);
const SCORE_RULES: ReviewRules = { categories: new Set(["tests", "scope"]), rubric_sha256: SCORE_SHA };

function scoreTask(slot: "A" | "B" | "C" = "B"): TaskEnvelope {
  return {
    ...task("build-review", []),
    execution_id: "e-9",
    card_id: "o/r#1",
    candidate: slot,
    issue: { number: 1, snapshot_sha256: SCORE_SHA },
    profile: { name: "r", sha256: SCORE_SHA },
    limits: { deadline_seconds: 60 },
  };
}

function raw(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 1,
    execution_id: "e-9",
    stage: "build-review",
    summary: "ok",
    observed_head_sha: GIT,
    inputs: [],
    status: "scored",
    candidate: "B",
    rubric_sha256: SCORE_SHA,
    categories: {
      tests: { score: 3, evidence: "t.py:1" },
      scope: { score: 4, evidence: "diff" },
    },
    findings: [{ severity: "minor", category: "tests", summary: "no test for the empty list" }],
    ...over,
  });
}

function codeOf(run: () => void): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ContractError);
    return (error as ContractError).code;
  }
  throw new Error("expected ContractError");
}

test("a valid score parses", async () => {
  const result = parseResult(raw(), scoreTask(), SCORE_RULES);
  expect(result.status).toBe("scored");
  if (result.status === "scored" && "categories" in result) expect(result.categories.tests?.score).toBe(3);
});

for (const bad of [3.5, "3", 5, -1, true]) {
  test(`score rejects ${JSON.stringify(bad)}`, async () => {
    const categories = { tests: { score: bad, evidence: "x" }, scope: { score: 4, evidence: "x" } };
    expect(codeOf(() => parseResult(raw({ categories }), scoreTask(), SCORE_RULES))).toBe("schema");
  });
}

test("a score rejects an unknown or missing category", async () => {
  const extra = {
    tests: { score: 3, evidence: "x" },
    scope: { score: 4, evidence: "x" },
    style: { score: 4, evidence: "x" },
  };
  expect(codeOf(() => parseResult(raw({ categories: extra }), scoreTask(), SCORE_RULES))).toBe("schema");
  expect(() =>
    parseResult(raw({ categories: { tests: { score: 3, evidence: "x" } } }), scoreTask(), SCORE_RULES),
  ).toThrow(ContractError);
});

test("a low score requires a finding", async () => {
  const low = { tests: { score: 2, evidence: "x" }, scope: { score: 4, evidence: "x" } };
  expect(() => parseResult(raw({ categories: low, findings: [] }), scoreTask(), SCORE_RULES)).toThrow(ContractError);
  const ok = raw({
    categories: low,
    findings: [{ severity: "major", category: "tests", summary: "no negative case" }],
  });
  expect(parseResult(ok, scoreTask(), SCORE_RULES).status).toBe("scored");
});

test("a four with a finding is normalized to three", async () => {
  const both = [
    { severity: "minor", category: "tests", summary: "a" },
    { severity: "minor", category: "scope", summary: "nit" },
  ];
  const result = parseResult(raw({ findings: both }), scoreTask(), SCORE_RULES) as ScoreResult;
  expect(result.categories.scope?.score).toBe(3);
  expect(result.categories.tests?.score).toBe(3);
});

test("a three without a finding is accepted as it is", async () => {
  const result = parseResult(raw({ findings: [] }), scoreTask(), SCORE_RULES) as ScoreResult;
  expect(result.categories.tests?.score).toBe(3);
});

test("receipts stored under older rules still load", async () => {
  const old = raw({ findings: [{ severity: "minor", category: "scope", summary: "nit" }] });
  expect(loadScoreReceipt(old).categories.scope?.score).toBe(4);
});

test("a blocking finding requires a location", async () => {
  const findings = [{ severity: "blocking", category: "tests", summary: "crash" }];
  expect(() => parseResult(raw({ findings }), scoreTask(), SCORE_RULES)).toThrow(ContractError);
});

test("another candidate or rubric is an identity error", async () => {
  expect(codeOf(() => parseResult(raw({ candidate: "A" }), scoreTask("B"), SCORE_RULES))).toBe("identity");
  expect(codeOf(() => parseResult(raw({ rubric_sha256: "c".repeat(64) }), scoreTask(), SCORE_RULES))).toBe("identity");
});

test("blocked needs a prerequisite and does not need categories", async () => {
  expect(
    parseResult(raw({ status: "blocked", categories: {}, prerequisite: "diff missing" }), scoreTask(), SCORE_RULES)
      .status,
  ).toBe("blocked");
  expect(() => parseResult(raw({ status: "blocked", categories: {} }), scoreTask(), SCORE_RULES)).toThrow(
    ContractError,
  );
});
