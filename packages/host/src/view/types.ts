/** What the console reads of a card: runs, reviews, decisions, pull request and deploy. */

import type {
  WorkflowAgentView,
  WorkflowCandidateView,
  WorkflowStageView,
  WorkflowsView,
  WorkflowView,
} from "@omnipatrol/config";
import type { Phase } from "@omnipatrol/kernel";
import type { Score } from "../store/rows.ts";

export type CardSummary = {
  card: string;
  repo: string;
  issue: number | null;
  native?: { url: string | null; sync: "local" | "pending" | "linked" };
  workflow: string;
  title: string;
  stage: string;
  state: string;
  reason: string;
  updatedAt: number;
};

export type RunInput = { kind: string; id: string; sha256: string };

export type Run = {
  executionId: string;
  harness: string;
  model: string;
  modelEffective?: string | null;
  effort?: string | null;
  profile?: string | null;
  profileHash?: string;
  /** The skills of its bundle the agent said it read, by full name. */
  skillsUsed?: string[];
  configHash?: string;
  inputs?: RunInput[];
  memoryUsed?: boolean;
  contextUsed?: boolean;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  state: string;
  attempt: number;
  infraRetry: number;
  startedAt: number | null;
  seconds: number | null;
  tokens: number;
  costUsd: number | null;
  reason: string;
  artifacts: string[];
};

export type Finding = {
  severity: "blocking" | "major" | "minor";
  category: string;
  summary: string;
  location: string | null;
};

export type Review = Run & { summary: string | null; findings: Finding[]; scores: Score[] };

export type Candidate = {
  slot: string;
  run: Run;
  earlier: Run[];
  review: Review | null;
  earlierReviews: Run[];
  total: number | null;
  eligible: boolean | null;
  ineligibleReason: string;
  winner: boolean;
};

export type Verdict = {
  kind: "highest" | "tiebreak" | "only" | "none" | "pending";
  winner: string | null;
  text: string;
};

/** One round of a stage; `rounds` of a stage are oldest first. */
export type Round = {
  generation: number;
  attempt: number;
  candidates: Candidate[];
  verdict: Verdict;
  invalidated: string | null;
};

export type StageView = { phase: Phase; rounds: Round[] };

export type PrView = {
  number: number;
  url: string;
  branch?: string;
  checks: string | null;
  status: "open" | "merged" | "cancelled";
};

export type DeployView = {
  status: "none" | "requested" | "ok" | "confirm" | "failed";
  message: string;
  /** The merge commit asked of the deploy service, and when it was asked or answered. */
  sha: string | null;
  at: number | null;
};

export type CardView = {
  workflow: string;
  summary: CardSummary;
  stages: StageView[];
  pr: PrView | null;
  deploy: DeployView;
  /** The internal TracePatrol session path for this card. */
  traceUrl?: string | null;
};

export type { WorkflowAgentView, WorkflowCandidateView, WorkflowStageView, WorkflowsView, WorkflowView };

export type ProposalDecision = "pending" | "started" | "discarded";
export type ProposalView = {
  card: string;
  repo: string;
  title: string;
  body: string;
  state: string;
  decision: ProposalDecision;
  decidedReason: string | null;
  runId: number | null;
  issueUrl: string | null;
  createdAt: number;
  updatedAt: number;
};
