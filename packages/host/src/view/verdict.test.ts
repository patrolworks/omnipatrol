/** The recorded selection becomes the console's verdict sentence, and the view contracts stay as planned. */

import { expect, test } from "bun:test";
import type { Phase } from "@omnipatrol/kernel";
import type { CardView as CardViewFromIndex } from "../index.ts";
import { deployOf, verdictOf } from "../index.ts";
import type { DeployRow } from "../store/deploys.ts";
import type { SelectionRow } from "../store/rows.ts";
import type {
  Candidate,
  CardView,
  DeployView,
  Finding,
  PrView,
  Review,
  Round,
  Run,
  StageView,
  Verdict,
} from "./types.ts";

function selection(partial: Partial<SelectionRow> = {}): SelectionRow {
  return {
    selection_id: "s-1",
    card_id: "P-1",
    generation: 1,
    phase: "Build",
    attempt: 1,
    winner_slot: null,
    winner_execution_id: null,
    rubric_sha256: "0".repeat(64),
    totals: {},
    eligible: {},
    reasons: {},
    tiebreak: null,
    feedback: {},
    created_at: 0,
    invalidated_at: null,
    exported_at: null,
    scores_exported_at: null,
    ...partial,
  };
}

test("pending without and with a reason", async () => {
  expect(verdictOf(null, ["A"], "")).toEqual({ kind: "pending", winner: null, text: "No decision yet." });
  expect(verdictOf(null, ["A"], "a build is still running")).toEqual({
    kind: "pending",
    winner: null,
    text: "No decision yet. a build is still running",
  });
});

test("none when the selection has no winner", async () => {
  const row = selection({ eligible: { A: false }, totals: { A: 55 }, reasons: { A: "total below 60" } });

  expect(verdictOf(row, ["A"], "")).toEqual({
    kind: "none",
    winner: null,
    text: "No eligible candidate. A was eliminated before the comparison (total below 60).",
  });
});

test("only when exactly one candidate is eligible", async () => {
  const row = selection({ winner_slot: "A", eligible: { A: true }, totals: { A: 100 } });

  expect(verdictOf(row, ["A"], "")).toEqual({
    kind: "only",
    winner: "A",
    text: "A was the only eligible candidate.",
  });
});

test("highest names the margin over the best other eligible candidate", async () => {
  const row = selection({ winner_slot: "A", eligible: { A: true, B: true }, totals: { A: 100, B: 95 } });

  expect(verdictOf(row, ["A", "B"], "")).toEqual({
    kind: "highest",
    winner: "A",
    text: "A won by the highest score: 100 against 95.",
  });
});

test("highest writes a decimal total with a comma", async () => {
  const row = selection({ winner_slot: "A", eligible: { A: true, B: true }, totals: { A: 100, B: 95.5 } });

  expect(verdictOf(row, ["A", "B"], "").text).toBe("A won by the highest score: 100 against 95.5.");
});

test("a tie on every eligible total names the letters and the criterion", async () => {
  const row = selection({
    winner_slot: "A",
    eligible: { A: true, B: true },
    totals: { A: 100, B: 100 },
    tiebreak: "fewer major findings",
  });

  expect(verdictOf(row, ["A", "B"], "")).toEqual({
    kind: "tiebreak",
    winner: "A",
    text: "Tie at 100 between A and B. A was chosen for having fewer major findings, not for a higher score.",
  });
});

test("a tiebreak over different totals lists only the eligible notes, alphabetically", async () => {
  const row = selection({
    winner_slot: "A",
    eligible: { A: true, B: true, C: true, D: false },
    totals: { A: 100, B: 100, C: 95, D: 99 },
    reasons: { D: "blocking finding" },
    tiebreak: "fewer tokens",
  });

  expect(verdictOf(row, ["A", "B", "C", "D"], "").text).toBe(
    "Tie-break: A was chosen for spending fewer tokens. Eligible scores: A 100, B 100, C 95. D was eliminated before the comparison (blocking finding).",
  );
});

test("the tiebreak text lists three letters with commas and a final e", async () => {
  const row = selection({
    winner_slot: "B",
    eligible: { A: true, B: true, C: true },
    totals: { A: 100, B: 100, C: 100 },
    tiebreak: "lower latency",
  });

  expect(verdictOf(row, ["A", "B", "C"], "").text).toBe(
    "Tie at 100 between A, B and C. B was chosen for being faster, not for a higher score.",
  );
});

const CRITERIA: [string, string][] = [
  ["fewer major findings", "for having fewer major findings"],
  ["higher score in the heaviest categories", "for the higher score in the heaviest categories"],
  ["fewer tokens", "for spending fewer tokens"],
  ["lower latency", "for being faster"],
  ["smaller output", "for delivering less text"],
  ["earlier slot", "for the candidate order"],
];

for (const [stored, shown] of CRITERIA) {
  test(`translates the criterion ${stored}`, async () => {
    const row = selection({
      winner_slot: "A",
      eligible: { A: true, B: true, C: true },
      totals: { A: 100, B: 100, C: 100 },
      tiebreak: stored,
    });

    expect(verdictOf(row, ["A", "B", "C"], "").text).toBe(
      `Tie at 100 between A, B and C. A was chosen ${shown}, not for a higher score.`,
    );
  });
}

test("reproduces an unknown criterion unchanged", async () => {
  const row = selection({
    winner_slot: "A",
    eligible: { A: true, B: true },
    totals: { A: 100, B: 100 },
    tiebreak: "coin toss",
  });

  expect(verdictOf(row, ["A", "B"], "").text).toBe(
    "Tie at 100 between A and B. A was chosen coin toss, not for a higher score.",
  );
});

function eliminatedText(reason: string): string {
  const row = selection({
    winner_slot: "A",
    eligible: { A: true, B: true, C: false },
    totals: { A: 100, B: 100, C: 80 },
    reasons: { C: reason },
    tiebreak: "earlier slot",
  });
  return verdictOf(row, ["A", "B", "C"], "").text;
}

const ELIMINATED_BASE = "Tie at 100 between A and B. A was chosen for the candidate order, not for a higher score.";

test("translates a floor reason", async () => {
  expect(eliminatedText("below the floor in coverage")).toBe(
    `${ELIMINATED_BASE} C was eliminated before the comparison (below the minimum in coverage).`,
  );
});

test("translates an integer total reason", async () => {
  expect(eliminatedText("total below 69")).toBe(
    `${ELIMINATED_BASE} C was eliminated before the comparison (total below 69).`,
  );
});

test("translates a decimal total reason with a comma", async () => {
  expect(eliminatedText("total below 69.5")).toBe(
    `${ELIMINATED_BASE} C was eliminated before the comparison (total below 69.5).`,
  );
});

test("translates a blocking finding", async () => {
  expect(eliminatedText("blocking finding")).toBe(
    `${ELIMINATED_BASE} C was eliminated before the comparison (blocking finding).`,
  );
});

test("translates any reason that starts with not reviewed", async () => {
  expect(eliminatedText("not reviewed: provider timeout")).toBe(
    `${ELIMINATED_BASE} C was eliminated before the comparison (without review).`,
  );
});

test("preserves an unknown reason unchanged", async () => {
  expect(eliminatedText("budget exhausted")).toBe(
    `${ELIMINATED_BASE} C was eliminated before the comparison (budget exhausted).`,
  );
});

test("lists more than one eliminated candidate alphabetically without mutating the slots", async () => {
  const slots = ["D", "C", "B", "A"];
  const row = selection({
    winner_slot: "A",
    eligible: { A: true, B: true, C: false, D: false },
    totals: { A: 100, B: 95, C: 50, D: 40 },
    reasons: { C: "below the floor in coverage", D: "total below 69" },
    tiebreak: "fewer tokens",
  });

  expect(verdictOf(row, slots, "").text).toBe(
    "Tie-break: A was chosen for spending fewer tokens. Eligible scores: A 100, B 95. C was eliminated before the comparison (below the minimum in coverage). D was eliminated before the comparison (total below 69).",
  );
  expect(slots).toEqual(["D", "C", "B", "A"]);
});

test("a winner verdict carries the eliminated suffix", async () => {
  const row = selection({
    winner_slot: "A",
    eligible: { A: true, B: true, C: false },
    totals: { A: 100, B: 95, C: 70 },
    reasons: { C: "blocking finding" },
  });

  expect(verdictOf(row, ["A", "B", "C"], "").text).toBe(
    "A won by the highest score: 100 against 95. C was eliminated before the comparison (blocking finding).",
  );
});

test("a slot absent from eligible did not deliver, without empty parentheses", async () => {
  const row = selection({ winner_slot: "A", eligible: { A: true }, totals: { A: 100 } });

  expect(verdictOf(row, ["C", "A"], "").text).toBe("A was the only eligible candidate. C did not deliver.");
});

test("eliminated and absent slots share one alphabetical suffix", async () => {
  const row = selection({
    winner_slot: "A",
    eligible: { A: true, B: false },
    totals: { A: 100, B: 40 },
    reasons: { B: "blocking finding" },
  });

  expect(verdictOf(row, ["C", "B", "A"], "").text).toBe(
    "A was the only eligible candidate. B was eliminated before the comparison (blocking finding). C did not deliver.",
  );
});

test("none still tells an absent slot that it did not deliver", async () => {
  const row = selection({ winner_slot: null, eligible: { B: false }, reasons: { B: "total below 60" } });

  expect(verdictOf(row, ["C", "A", "B"], "").text).toBe(
    "No eligible candidate. A did not deliver. B was eliminated before the comparison (total below 60). C did not deliver.",
  );
});

const RUN: Run = {
  executionId: "e-1",
  harness: "claude",
  model: "m",
  state: "accepted",
  attempt: 1,
  infraRetry: 0,
  startedAt: 10,
  seconds: 5,
  tokens: 100,
  costUsd: 0.25,
  reason: "",
  artifacts: ["a-1"],
};

const FINDING: Finding = {
  severity: "major",
  category: "coverage",
  summary: "a path is untested",
  location: "packages/host/src/view/verdict.ts",
};

const REVIEW: Review = {
  ...RUN,
  summary: null,
  findings: [FINDING],
  scores: [{ category: "coverage", score: 90, evidence: "tests" }],
};

const CANDIDATE: Candidate = {
  slot: "A",
  run: RUN,
  earlier: [],
  review: REVIEW,
  earlierReviews: [],
  total: 90,
  eligible: true,
  ineligibleReason: "",
  winner: true,
};

const VERDICT: Verdict = { kind: "only", winner: "A", text: "A was the only eligible candidate." };

const ROUND: Round = { generation: 1, attempt: 1, candidates: [CANDIDATE], verdict: VERDICT, invalidated: null };

const PHASE: Phase = "Spec";

const STAGE: StageView = { phase: PHASE, rounds: [ROUND] };

const PR: PrView = { number: 7, url: "https://example.test/pr/7", checks: null, status: "open" };

const DEPLOY_STATUSES: DeployView["status"][] = ["none", "requested", "ok", "confirm", "failed"];

const CARD_VIEW: CardView = {
  workflow: "default",
  summary: {
    card: "P-1",
    repo: "o/r",
    issue: 1,
    workflow: "default",
    title: "a title",
    stage: "Build",
    state: "idle",
    reason: "",
    updatedAt: 1,
  },
  stages: [STAGE, { phase: "Build", rounds: [] }],
  pr: PR,
  deploy: { status: "ok", message: "Deployed.", sha: "a".repeat(40), at: 5 },
};

test("the view contracts compile and keep their fields", async () => {
  expect(CARD_VIEW.summary.card).toBe("P-1");
  expect(CARD_VIEW.stages[0]?.phase).toBe("Spec");
  const deployViews: DeployView[] = DEPLOY_STATUSES.map((status) => ({ status, message: "", sha: null, at: null }));
  expect(deployViews).toHaveLength(5);
});

test("the public index exposes the view functions and types", async () => {
  expect(verdictOf(null, [], "")).toEqual({ kind: "pending", winner: null, text: "No decision yet." });
  expect(deployOf(null)).toEqual({ status: "none", message: "", sha: null, at: null });
  const view: CardViewFromIndex = CARD_VIEW;
  expect(view.deploy.status).toBe("ok");
});

test("deployOf turns a deploys row into the status the console shows", async () => {
  const row = (state: "requested" | "ok" | "needs_confirm" | "failed", over: Partial<DeployRow> = {}): DeployRow => ({
    card_id: "P-1",
    sha: "b".repeat(40),
    request_id: "dep-1",
    state,
    confirm: false,
    requested_by: "alice",
    requested_at: 10,
    finished_at: null,
    message: null,
    ...over,
  });
  expect(deployOf(row("requested"))).toEqual({ status: "requested", message: "", sha: "b".repeat(40), at: 10 });
  expect(deployOf(row("ok", { finished_at: 20, message: "Deployed." }))).toEqual({
    status: "ok",
    message: "Deployed.",
    sha: "b".repeat(40),
    at: 20,
  });
  expect(deployOf(row("needs_confirm", { finished_at: 21, message: "migrations" })).status).toBe("confirm");
  expect(deployOf(row("failed", { finished_at: 22, message: "disk full" }))).toMatchObject({
    status: "failed",
    message: "disk full",
    at: 22,
  });
});
