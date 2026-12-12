import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScoreFinding, ScoreResult } from "./contracts.ts";
import { buildGates, planGates, requirementIds, specGates } from "./gates.ts";
import { loadRubric, RubricError, withTieMargin } from "./rubrics.ts";
import { type Evidence, select, total } from "./scoring.ts";

const ROOT = join(import.meta.dir, "../../..");
const SHA = "a".repeat(64);
const GIT = "b".repeat(40);
const [BUILD] = loadRubric(join(ROOT, "rubrics/build.yaml"));
const GOOD = { correctness: 4, tests: 3, scope: 3, simplicity: 2, safety: 4 };
const OK_GATES = [
  { id: "patch_applies" as const, passed: true, detail: "" },
  { id: "required_checks_pass" as const, passed: true, detail: "" },
];

function score(slot: "A" | "B" | "C", notes: Record<string, number>, findings: ScoreFinding[] = []): ScoreResult {
  const auto: ScoreFinding[] = Object.entries(notes)
    .filter(([category, value]) => value <= 3 && !findings.some((finding) => finding.category === category))
    .map(([category]) => ({ severity: "minor", category, summary: "needs work", location: null }));
  return {
    schema_version: 1,
    execution_id: "e-1",
    stage: "build-review",
    summary: "s",
    skills_used: [],
    observed_head_sha: GIT,
    inputs: [],
    outputs: [],
    prerequisite: null,
    status: "scored",
    candidate: slot,
    rubric_sha256: SHA,
    categories: Object.fromEntries(
      Object.entries(notes).map(([id, value]) => [id, { score: value, evidence: "file:1" }]),
    ),
    findings: [...findings, ...auto],
  };
}

function ev(
  slot: "A" | "B" | "C",
  notes: Record<string, number> = GOOD,
  extra: Partial<Evidence> & { findings?: ScoreFinding[] } = {},
): Evidence {
  const { findings = [], ...rest } = extra;
  return {
    slot,
    gates: OK_GATES,
    score: score(slot, notes, findings),
    review_failed: null,
    size: 0,
    tokens: 0,
    latency_seconds: 0,
    ...rest,
  };
}

test("rubric files load", async () => {
  for (const stage of ["spec", "plan", "build"]) {
    const [rubric, sha] = loadRubric(join(ROOT, `rubrics/${stage}.yaml`));
    expect(sha).toHaveLength(64);
    expect(rubric.threshold).toBe(70);
    expect(rubric.tie_margin).toBe(0);
    expect(rubric.categories.every((category) => category.weight >= 1)).toBe(true);
  }
});

test("a bad rubric is rejected", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "patrol-rubric-")), "r.yaml");
  writeFileSync(path, "schema: patrol.rubric.v1\nstage: Build\nthreshold: 70\ngates: []\ncategories: []\n");
  expect(() => loadRubric(path)).toThrow(RubricError);
});

test("total formula", async () => {
  expect(total(BUILD, score("A", GOOD))).toBe(85.4);
});

test("the floor makes a candidate ineligible", async () => {
  const result = select(BUILD, [ev("A", { ...GOOD, safety: 2 })]);
  expect(result.winner).toBeNull();
  expect(result.reasons.A).toContain("floor");
});

test("a blocking finding makes a candidate ineligible", async () => {
  const findings: ScoreFinding[] = [
    { severity: "blocking", category: "correctness", summary: "crash", location: "a.py:3" },
  ];
  const result = select(BUILD, [ev("A", { ...GOOD, correctness: 3 }, { findings })]);
  expect(result.winner).toBeNull();
  expect(result.reasons.A).toBe("blocking finding");
  expect(result.feedback.A?.some((line) => line.includes("crash"))).toBe(true);
});

test("a failed gate makes a candidate ineligible", async () => {
  const evidence: Evidence = {
    slot: "A",
    gates: [{ id: "required_checks_pass", passed: false, detail: "required checks: failure" }],
    score: score("A", GOOD),
    review_failed: null,
    size: 0,
    tokens: 0,
    latency_seconds: 0,
  };
  const result = select(BUILD, [evidence]);
  expect(result.winner).toBeNull();
  expect(result.reasons.A).toContain("required_checks_pass");
  expect(result.feedback.A?.[0]).toStartWith("Gate required_checks_pass failed");
});

test("below the threshold there is no winner and each slot gets feedback", async () => {
  const low = { correctness: 3, tests: 2, scope: 2, simplicity: 2, safety: 3 };
  const result = select(BUILD, [ev("A", low), ev("B", low)]);
  expect(result.winner).toBeNull();
  expect(Object.keys(result.feedback).sort()).toEqual(["A", "B"]);
});

test("the higher total wins", async () => {
  const result = select(BUILD, [ev("A"), ev("B", { ...GOOD, tests: 4 })]);
  expect(result.winner).toBe("B");
  expect(result.tiebreak).toBeNull();
});

test("identical candidates pick slot A", async () => {
  const result = select(BUILD, [ev("B"), ev("A")]);
  expect(result.winner).toBe("A");
  expect(result.tiebreak).toBe("earlier slot");
});

test("fewer major findings win a tie", async () => {
  const findings: ScoreFinding[] = [{ severity: "major", category: "scope", summary: "extra file", location: null }];
  const result = select(BUILD, [ev("A", GOOD, { findings }), ev("B")]);
  expect(result.winner).toBe("B");
  expect(result.tiebreak).toBe("fewer major findings");
});

test("heavier categories win a tie", async () => {
  const a = { correctness: 3, tests: 4, scope: 4, simplicity: 3, safety: 4 };
  const b = { correctness: 4, tests: 3, scope: 3, simplicity: 4, safety: 4 };
  expect(total(BUILD, score("A", a))).toBe(total(BUILD, score("B", b)));
  expect(select(BUILD, [ev("A", a), ev("B", b)]).winner).toBe("B");
});

test("fewer tokens win a tie", async () => {
  const result = select(BUILD, [ev("A", GOOD, { tokens: 900 }), ev("B", GOOD, { tokens: 500 })]);
  expect(result.winner).toBe("B");
  expect(result.tiebreak).toBe("fewer tokens");
});

test("lower latency wins when tokens are equal", async () => {
  const result = select(BUILD, [
    ev("A", GOOD, { tokens: 500, latency_seconds: 300 }),
    ev("B", GOOD, { tokens: 500, latency_seconds: 120 }),
  ]);
  expect(result.winner).toBe("B");
  expect(result.tiebreak).toBe("lower latency");
});

test("smaller output decides after latency", async () => {
  const result = select(BUILD, [ev("A", GOOD, { size: 900 }), ev("B", GOOD, { size: 100 })]);
  expect(result.winner).toBe("B");
  expect(result.tiebreak).toBe("smaller output");
});

test("tie margin lets efficiency decide", async () => {
  const higher = { ...GOOD, simplicity: 3 };
  const delta = total(BUILD, score("A", higher)) - total(BUILD, score("B", GOOD));
  expect(delta.toFixed(1)).toBe("2.1");
  const narrow = select(withTieMargin(BUILD, 2), [ev("A", higher, { tokens: 9000 }), ev("B", GOOD, { tokens: 100 })]);
  expect(narrow.winner).toBe("A");
  expect(narrow.tiebreak).toBeNull();
  const wide = select(withTieMargin(BUILD, 3), [ev("A", higher, { tokens: 9000 }), ev("B", GOOD, { tokens: 100 })]);
  expect(wide.winner).toBe("B");
  expect(wide.tiebreak).toBe("fewer tokens");
});

test("a failed review makes the slot ineligible", async () => {
  const failed: Evidence = {
    slot: "A",
    gates: OK_GATES,
    score: null,
    review_failed: "timed out",
    size: 0,
    tokens: 0,
    latency_seconds: 0,
  };
  const result = select(BUILD, [failed, ev("B")]);
  expect(result.winner).toBe("B");
  expect(result.reasons.A).toContain("timed out");
});

test("select is pure", async () => {
  const inputs = [ev("A", GOOD, { tokens: 5 }), ev("B", { ...GOOD, tests: 4 })];
  const frozen = structuredClone(inputs);
  const first = select(BUILD, inputs);
  for (let i = 0; i < 100; i += 1) expect(select(BUILD, inputs)).toEqual(first);
  expect(inputs).toEqual(frozen);
});

const SPEC = "# Goal\nx\n## Requirements\n- R1: a\n- **R2**: b\nR3) c\n## Out of scope\nn\n## Acceptance\nok\n";

test("requirement ids in all formats", async () => {
  expect(requirementIds(SPEC)).toEqual(["R1", "R2", "R3"]);
});

test("a spec requires ids and sections", async () => {
  const [rubric] = loadRubric(join(ROOT, "rubrics/spec.yaml"));
  expect(specGates(SPEC, rubric).every((gate) => gate.passed)).toBe(true);
  const bad = Object.fromEntries(specGates("# Goal\nno ids\n", rubric).map((gate) => [gate.id, gate]));
  expect(bad.requirement_ids?.passed).toBe(false);
  expect(bad.required_sections?.passed).toBe(false);
  expect(bad.required_sections?.detail).toContain("Requirements");
});

test("a plan must cover every requirement", async () => {
  const [rubric] = loadRubric(join(ROOT, "rubrics/plan.yaml"));
  const plan = "### Task 1\nR1 with a test\n### Task 2\nR3, test x\n";
  const gates = Object.fromEntries(planGates(plan, SPEC, rubric).map((gate) => [gate.id, gate]));
  expect(gates.requirements_covered?.passed).toBe(false);
  expect(gates.requirements_covered?.detail).toBe("not covered: R2");
  expect(gates.tasks_have_tests?.passed).toBe(true);
});

test("a task without a test fails", async () => {
  const [rubric] = loadRubric(join(ROOT, "rubrics/plan.yaml"));
  const gates = Object.fromEntries(
    planGates("### Task 1\nR1 R2 R3\n### Task 2\nnothing\n", SPEC, rubric).map((gate) => [gate.id, gate]),
  );
  expect(gates.tasks_have_tests?.passed).toBe(false);
  expect(gates.tasks_have_tests?.detail).toContain("Task 2");
});

test("a deleted test file fails the gate", async () => {
  const patch = new TextEncoder().encode(
    "diff --git a/tests/test_x.py b/tests/test_x.py\ndeleted file mode 100644\nindex 1..0\n",
  );
  const gates = Object.fromEntries(buildGates(patch, true, "", "success", BUILD).map((gate) => [gate.id, gate]));
  expect(gates.no_tests_deleted?.passed).toBe(false);
  expect(gates.no_tests_deleted?.detail).toContain("tests/test_x.py");
  const kept = new TextEncoder().encode("diff --git a/src/x.py b/src/x.py\ndeleted file mode 100644\n");
  const ok = Object.fromEntries(buildGates(kept, true, "", "success", BUILD).map((gate) => [gate.id, gate]));
  expect(ok.no_tests_deleted?.passed).toBe(true);
});

test("pending checks are not a pass", async () => {
  const gates = Object.fromEntries(
    buildGates(new Uint8Array(), true, "", "pending", BUILD).map((gate) => [gate.id, gate]),
  );
  expect(gates.required_checks_pass?.passed).toBe(false);
});

test("only task headings count as tasks", async () => {
  const [rubric] = loadRubric(join(ROOT, "rubrics/plan.yaml"));
  const plan = "## Solution\nx\n### Task 1: core\nR1 R2 R3 with a test\n### Risks\nnone\n### Rollback\nrevert\n";
  const gates = Object.fromEntries(planGates(plan, SPEC, rubric).map((gate) => [gate.id, gate]));
  expect(gates.tasks_have_tests?.passed).toBe(true);
});
