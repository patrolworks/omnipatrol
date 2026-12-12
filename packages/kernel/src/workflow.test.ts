import { expect, test } from "bun:test";
import type { Phase, Stage } from "./contracts.ts";
import { type Decision, decide, nextPhase, type Outcome, type Rules } from "./workflow.ts";

const AUTO: Rules = { handoff: "automatic", max_review_attempts: 3 };
const MAN: Rules = { handoff: "manual", max_review_attempts: 3 };
const stages = [
  "spec",
  "spec-review",
  "plan",
  "plan-review",
  "build",
  "build-review",
] as const satisfies readonly Stage[];

const transitions: Array<[Stage, number, Outcome, Rules, Decision]> = [
  ["spec", 1, { kind: "ProducerSucceeded" }, AUTO, { kind: "Dispatch", stage: "spec-review", attempt: 1 }],
  ["spec", 2, { kind: "ProducerSucceeded" }, AUTO, { kind: "Dispatch", stage: "spec-review", attempt: 2 }],
  ["spec-review", 1, { kind: "ReviewApproved" }, AUTO, { kind: "Dispatch", stage: "plan", attempt: 1 }],
  ["spec-review", 1, { kind: "ReviewApproved" }, MAN, { kind: "AwaitApproval", phase: "Spec" }],
  ["plan-review", 2, { kind: "ReviewApproved" }, AUTO, { kind: "Dispatch", stage: "build", attempt: 1 }],
  ["build-review", 1, { kind: "ReviewApproved" }, AUTO, { kind: "AwaitCi" }],
  ["build-review", 1, { kind: "ReviewApproved" }, MAN, { kind: "AwaitCi" }],
  ["spec-review", 1, { kind: "ChangesRequested" }, AUTO, { kind: "Dispatch", stage: "spec", attempt: 2 }],
  ["build-review", 2, { kind: "ChangesRequested" }, AUTO, { kind: "Dispatch", stage: "build", attempt: 3 }],
  ["build-review", 1, { kind: "BuildVerdict", ci: "success" }, AUTO, { kind: "MarkReady" }],
  ["build-review", 1, { kind: "BuildVerdict", ci: "pending" }, AUTO, { kind: "AwaitCi" }],
  ["build-review", 1, { kind: "BuildVerdict", ci: "failure" }, AUTO, { kind: "Dispatch", stage: "build", attempt: 2 }],
  ["build-review", 1, { kind: "Merged", compliant: true }, AUTO, { kind: "Done" }],
];

for (const [stage, attempt, outcome, rules, want] of transitions) {
  test(`${stage}#${attempt} ${outcome.kind} -> ${want.kind}`, async () => {
    expect(decide({ stage, attempt }, outcome, rules)).toEqual(want);
  });
}

const blocks: Array<[Stage, number, Outcome]> = [
  ["plan-review", 3, { kind: "ChangesRequested" }],
  ["spec", 1, { kind: "StepBlocked", reason: "x" }],
  ["build-review", 3, { kind: "BuildVerdict", ci: "failure" }],
  ["build-review", 1, { kind: "BuildVerdict", ci: "infra" }],
  ["build-review", 1, { kind: "ClosedUnmerged" }],
];

for (const [stage, attempt, outcome] of blocks) {
  test(`${stage}#${attempt} ${outcome.kind} blocks`, async () => {
    expect(decide({ stage, attempt }, outcome, AUTO).kind).toBe("Block");
  });
}

test("a noncompliant merge is a violation", async () => {
  expect(decide({ stage: "build-review", attempt: 1 }, { kind: "Merged", compliant: false }, AUTO).kind).toBe(
    "RecordViolation",
  );
});

test("mismatched outcomes block", async () => {
  expect(decide({ stage: "spec-review", attempt: 1 }, { kind: "ProducerSucceeded" }, AUTO).kind).toBe("Block");
  expect(decide({ stage: "spec", attempt: 1 }, { kind: "ReviewApproved" }, AUTO).kind).toBe("Block");
  expect(decide({ stage: "spec", attempt: 1 }, { kind: "ChangesRequested" }, AUTO).kind).toBe("Block");
  expect(decide({ stage: "plan-review", attempt: 1 }, { kind: "BuildVerdict", ci: "success" }, AUTO).kind).toBe(
    "Block",
  );
});

test("every outcome produces a decision", async () => {
  const outcomes: Outcome[] = [
    { kind: "ProducerSucceeded" },
    { kind: "ReviewApproved" },
    { kind: "ChangesRequested" },
    { kind: "StepBlocked", reason: "x" },
    { kind: "Merged", compliant: true },
    { kind: "Merged", compliant: false },
    { kind: "ClosedUnmerged" },
    ...(["success", "failure", "pending", "infra"] as const).map((ci) => ({ kind: "BuildVerdict" as const, ci })),
  ];
  for (const stage of stages) {
    for (const attempt of [1, 3, 9]) {
      for (const outcome of outcomes) {
        for (const rules of [AUTO, MAN]) expect(decide({ stage, attempt }, outcome, rules)).toBeDefined();
      }
    }
  }
});

test("next phase", async () => {
  expect([nextPhase("Spec"), nextPhase("Plan"), nextPhase("Build")]).toEqual([
    "Plan",
    "Build",
    null,
  ] satisfies Array<Phase | null>);
});
