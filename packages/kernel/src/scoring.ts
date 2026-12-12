/** Deterministic choice between candidates. The same evidence always gives the same selection. */

import type { ScoreResult } from "./contracts.ts";
import type { GateResult } from "./gates.ts";
import type { Rubric } from "./rubrics.ts";

export type Evidence = {
  slot: string;
  gates: readonly GateResult[];
  score: ScoreResult | null;
  review_failed: string | null;
  size: number;
  tokens: number;
  latency_seconds: number;
};

export type Selection = {
  winner: string | null;
  totals: Record<string, number>;
  eligible: Record<string, boolean>;
  reasons: Record<string, string>;
  tiebreak: string | null;
  feedback: Record<string, string[]>;
};

const TIEBREAKS = [
  "fewer major findings",
  "higher score in the heaviest categories",
  "fewer tokens",
  "lower latency",
  "smaller output",
  "earlier slot",
] as const;

export function total(rubric: Rubric, score: ScoreResult): number {
  const weights = rubric.categories.reduce((sum, category) => sum + category.weight, 0);
  const points = rubric.categories.reduce(
    (sum, category) => sum + category.weight * (score.categories[category.id]?.score ?? 0),
    0,
  );
  return round1((100 * points) / (4 * weights));
}

export function select(rubric: Rubric, candidates: readonly Evidence[]): Selection {
  const totals: Record<string, number> = {};
  for (const candidate of candidates) {
    if (candidate.score?.status === "scored") totals[candidate.slot] = total(rubric, candidate.score);
  }
  const reasons = Object.fromEntries(candidates.map((candidate) => [candidate.slot, ineligible(rubric, candidate)]));
  const eligible = Object.fromEntries(Object.entries(reasons).map(([slot, reason]) => [slot, reason === ""]));
  const pool = candidates.filter((candidate) => eligible[candidate.slot]);
  if (pool.length === 0) {
    return {
      winner: null,
      totals,
      eligible,
      reasons,
      tiebreak: null,
      feedback: Object.fromEntries(candidates.map((candidate) => [candidate.slot, feedback(candidate)])),
    };
  }
  const best = Math.max(...pool.map((candidate) => totals[candidate.slot] ?? 0));
  const tied = pool
    .filter((candidate) => (totals[candidate.slot] ?? 0) >= best - rubric.tie_margin)
    .sort((a, b) => compareKey(tieKey(rubric, a), tieKey(rubric, b)));
  const winner = tied[0];
  if (!winner) return { winner: null, totals, eligible, reasons, tiebreak: null, feedback: {} };
  let tiebreak: string | null = null;
  const first = tied[0];
  const second = tied[1];
  if (first && second) {
    const left = tieKey(rubric, first);
    const right = tieKey(rubric, second);
    const index = left.findIndex((value, i) => value !== right[i]);
    tiebreak = index >= 0 ? (TIEBREAKS.at(index) ?? null) : null;
  }
  return { winner: winner.slot, totals, eligible, reasons, tiebreak, feedback: {} };
}

function ineligible(rubric: Rubric, evidence: Evidence): string {
  const failed = evidence.gates.filter((gate) => !gate.passed);
  if (failed.length > 0) {
    return failed.map((gate) => `gate ${gate.id} failed${gate.detail ? `: ${gate.detail}` : ""}`).join("; ");
  }
  if (evidence.review_failed) return `review failed: ${evidence.review_failed}`;
  if (evidence.score === null) return "not reviewed";
  if (evidence.score.status === "blocked") return `review blocked: ${evidence.score.prerequisite}`;
  if (evidence.score.findings.some((finding) => finding.severity === "blocking")) return "blocking finding";
  const low = rubric.categories
    .filter((category) => (evidence.score?.categories[category.id]?.score ?? 0) < category.floor)
    .map((category) => category.id);
  if (low.length > 0) return `below the floor in ${low.join(", ")}`;
  if (total(rubric, evidence.score) < rubric.threshold) return `total below ${formatG(rubric.threshold)}`;
  return "";
}

function feedback(evidence: Evidence): string[] {
  const out = evidence.gates
    .filter((gate) => !gate.passed)
    .map((gate) => `Gate ${gate.id} failed: ${gate.detail || "see the rubric"}`);
  if (evidence.score) {
    for (const finding of evidence.score.findings) {
      if (finding.severity === "blocking" || finding.severity === "major") {
        out.push(
          `[${finding.severity}] ${finding.category}: ${finding.summary}${finding.location ? ` (${finding.location})` : ""}`,
        );
      }
    }
    if (evidence.score.status === "blocked" && evidence.score.prerequisite) {
      out.push(`Reviewer could not score: ${evidence.score.prerequisite}`);
    }
  }
  return out;
}

function tieKey(rubric: Rubric, evidence: Evidence): [number, number, number, number, number, string] {
  const score = evidence.score;
  if (!score) return [0, 0, evidence.tokens, evidence.latency_seconds, evidence.size, evidence.slot];
  const top = Math.max(...rubric.categories.map((category) => category.weight));
  const heavy = rubric.categories
    .filter((category) => category.weight === top)
    .reduce((sum, category) => sum + (score.categories[category.id]?.score ?? 0), 0);
  const majors = score.findings.filter((finding) => finding.severity === "major").length;
  return [majors, -heavy, evidence.tokens, evidence.latency_seconds, evidence.size, evidence.slot];
}

function compareKey(left: readonly (number | string)[], right: readonly (number | string)[]): number {
  for (let i = 0; i < left.length; i += 1) {
    const a = left.at(i);
    const b = right.at(i);
    if (a === undefined || b === undefined || a === b) continue;
    return a < b ? -1 : 1;
  }
  return 0;
}

function round1(value: number): number {
  const scaled = value * 10;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  if (Math.abs(diff - 0.5) < 1e-9) return (floor % 2 === 0 ? floor : floor + 1) / 10;
  return Math.round(scaled) / 10;
}

function formatG(value: number): string {
  return String(value);
}
