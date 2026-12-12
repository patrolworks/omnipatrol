/** Workflow, stage, and agent schemas and validation helpers for omnipatrol.yaml. */

import { basename } from "node:path";
import { isReview, PHASES, type Phase, phaseOf, SLOTS, type Stage } from "@omnipatrol/kernel";
import { z } from "zod";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const HARNESS = ["agy", "claude", "codex", "grok", "opencode", "pi"] as const;
export const EFFORT = ["low", "medium", "high", "xhigh", "max"] as const;
export const CONTEXT_KINDS = ["memory", "codebase", "repo", "impact"] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];

export const contextList = z
  .array(z.enum(CONTEXT_KINDS))
  .refine((items) => new Set(items).size === items.length, "repeated context");

export const agentRef = z.string().regex(/^[a-z][a-z0-9-]{1,63}:[a-z][a-z0-9-]{1,63}$/, "expected <plugin>:<agent>");

export const agentSchema = z.strictObject({
  agent: agentRef,
  harness: z.enum(HARNESS),
  model: z.string().min(1),
  effort: z.enum(EFFORT).nullable().default(null),
  contexts: contextList.default([]),
});

export const stageSchema = z.strictObject({
  candidates: z.array(agentSchema).min(1).max(SLOTS.length),
  reviewer: agentSchema,
  reviewer_fallback: agentSchema.nullable().default(null),
  rubric: z.string().min(1),
});

export const WORKFLOW_NAME = /^[a-z][a-z0-9-]{0,30}$/;

export const workflowSchema = z.strictObject({
  default: z.boolean().default(false),
  description: z.string().default(""),
  handoff: z.enum(["automatic", "manual"]).default("automatic"),
  max_review_attempts: z.int().positive().default(3),
  max_infra_retries: z.int().min(0).default(2),
  enabled_through: z.enum(PHASES).default("Build"),
  stages: z.record(z.string(), stageSchema),
});

export type AgentRef = z.infer<typeof agentSchema> & { label: string };

export type StageConfig = {
  candidates: AgentRef[];
  reviewer: AgentRef;
  reviewer_fallback: AgentRef | null;
  rubric: string;
  slots: readonly string[];
  agent(stage: Stage, slot: string, avoid?: ReadonlySet<string>): AgentRef;
  agentOf(stage: Stage, slot: string, harness: string): AgentRef | null;
};

export type WorkflowConfig = {
  name: string;
  default: boolean;
  description: string;
  handoff: "automatic" | "manual";
  max_review_attempts: number;
  max_infra_retries: number;
  enabled_through: Phase;
  stages: Record<Phase, StageConfig>;
  stage(stage: Stage | Phase): StageConfig;
};

export function agentLabel(agent: Omit<AgentRef, "label">): string {
  const effort = agent.effort ? ` (${agent.effort})` : "";
  return `${agent.harness}/${agent.model}${effort}`;
}

export function validateWorkflowContexts(
  workflows: Record<string, z.infer<typeof workflowSchema>>,
  ctx: z.RefinementCtx,
): void {
  const wfEntries = Object.entries(workflows);
  if (wfEntries.length === 0) ctx.addIssue("configure at least one workflow");
  if (wfEntries.filter(([, wf]) => wf.default).length !== 1) {
    ctx.addIssue("exactly one workflow must set default: true");
  }
  for (const [wfName, wf] of wfEntries) {
    if (!WORKFLOW_NAME.test(wfName)) ctx.addIssue(`workflows.${wfName}: invalid workflow name`);
    for (const [phase, stage] of Object.entries(wf.stages)) {
      const reviewers = [
        { agent: stage.reviewer, name: `${phase.toLowerCase()}-review A`, impact: phase === "Build" },
        ...(stage.reviewer_fallback
          ? [{ agent: stage.reviewer_fallback, name: `${phase.toLowerCase()}-review B`, impact: phase === "Build" }]
          : []),
      ];
      for (const person of reviewers) {
        if (person.agent.contexts.includes("memory")) ctx.addIssue(`reviewers never receive memory: ${person.name}`);
        if (person.agent.contexts.includes("impact") && !person.impact)
          ctx.addIssue(`impact is only for the build reviewer: ${person.name}`);
      }
      stage.candidates.forEach((agent, index) => {
        if (agent.contexts.includes("impact"))
          ctx.addIssue(`impact is only for the build reviewer: ${phase.toLowerCase()} ${SLOTS[index] ?? index}`);
      });
    }
  }
}

export function buildWorkflows(raw: Record<string, z.infer<typeof workflowSchema>>): Record<string, WorkflowConfig> {
  const out: Record<string, WorkflowConfig> = {};
  for (const [name, wf] of Object.entries(raw)) {
    const stages = stageMap(wf.stages);
    out[name] = {
      name,
      default: wf.default,
      description: wf.description,
      handoff: wf.handoff,
      max_review_attempts: wf.max_review_attempts,
      max_infra_retries: wf.max_infra_retries,
      enabled_through: wf.enabled_through,
      stages,
      stage(stage) {
        const phase = (PHASES as readonly string[]).includes(stage) ? (stage as Phase) : phaseOf(stage as Stage);
        const found = stages[phase];
        if (!found) throw new ConfigError(`missing stage ${stage}`);
        return found;
      },
    };
  }
  return out;
}

/** The old `profile:` key names no plugin. It gets its own message, with the slot, instead of an unknown-key error. */
export function refuseProfiles(raw: unknown): void {
  const workflows = (raw as { workflows?: Record<string, { stages?: Record<string, unknown> } | null> } | null)
    ?.workflows;
  if (!workflows || typeof workflows !== "object") return;
  for (const [wfName, wf] of Object.entries(workflows)) {
    const stages = wf?.stages;
    if (!stages || typeof stages !== "object") continue;
    for (const [stage, settings] of Object.entries(stages)) {
      const row = settings as { candidates?: unknown[]; reviewer?: unknown; reviewer_fallback?: unknown } | null;
      const slots: [string, unknown][] = [
        ...(Array.isArray(row?.candidates)
          ? row.candidates.map((agent, index): [string, unknown] => [SLOTS[index] ?? String(index), agent])
          : []),
        ["reviewer", row?.reviewer],
        ["reviewer_fallback", row?.reviewer_fallback],
      ];
      for (const [slot, agent] of slots) {
        if (agent && typeof agent === "object" && "profile" in agent)
          throw new ConfigError(
            `workflows.${wfName}.stages.${stage}.${slot}: profile is replaced by agent: <plugin>:<agent>`,
          );
      }
    }
  }
}

export function dumpWorkflows(workflows: Record<string, WorkflowConfig>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(workflows).map(([wfName, wf]) => [
      wfName,
      {
        default: wf.default,
        description: wf.description,
        handoff: wf.handoff,
        max_review_attempts: wf.max_review_attempts,
        max_infra_retries: wf.max_infra_retries,
        enabled_through: wf.enabled_through,
        stages: Object.fromEntries(
          Object.entries(wf.stages).map(([phase, stage]) => [
            phase,
            {
              candidates: stage.candidates.map(plainAgent),
              reviewer: plainAgent(stage.reviewer),
              reviewer_fallback: stage.reviewer_fallback ? plainAgent(stage.reviewer_fallback) : null,
              rubric: stage.rubric,
            },
          ]),
        ),
      },
    ]),
  );
}

function stageMap(raw: Record<string, z.infer<typeof stageSchema>>): Record<Phase, StageConfig> {
  const missing = PHASES.filter((phase) => !(phase in raw));
  if (missing.length > 0) throw new ConfigError(`stages missing: ${missing.join(", ")}`);
  const stages = {} as Record<Phase, StageConfig>;
  for (const phase of PHASES) {
    const row = raw[phase];
    if (!row) throw new ConfigError(`stages missing: ${phase}`);
    stages[phase] = finishStage(row);
  }
  return stages;
}

function finishStage(row: z.infer<typeof stageSchema>): StageConfig {
  const candidates = row.candidates.map(finishAgent);
  const reviewer = finishAgent(row.reviewer);
  const fallback = row.reviewer_fallback ? finishAgent(row.reviewer_fallback) : null;
  const producers = new Set(candidates.map((agent) => agent.harness));
  if (producers.has(reviewer.harness)) {
    throw new ConfigError(
      `the reviewer harness ${reviewer.harness} also produces a candidate; nobody reviews its own work`,
    );
  }
  if (fallback && (producers.has(fallback.harness) || fallback.harness === reviewer.harness)) {
    throw new ConfigError(
      `the reviewer fallback harness ${fallback.harness} must differ from the reviewer and every candidate`,
    );
  }
  const slots = SLOTS.slice(0, candidates.length);
  return {
    candidates,
    reviewer,
    reviewer_fallback: fallback,
    rubric: row.rubric,
    slots,
    agent(stage, slot, avoid = new Set()) {
      if (!isReview(stage)) {
        const found = candidates[SLOTS.indexOf(slot as (typeof SLOTS)[number])];
        if (!found) throw new ConfigError(`no candidate for slot ${slot}`);
        return found;
      }
      if (fallback && avoid.has(reviewer.harness)) return fallback;
      return reviewer;
    },
    agentOf(stage, slot, harness) {
      const options = isReview(stage) ? [reviewer, fallback] : [this.agent(stage, slot)];
      return options.find((agent) => agent?.harness === harness) ?? null;
    },
  };
}

function finishAgent(agent: z.infer<typeof agentSchema>): AgentRef {
  return { ...agent, label: agentLabel(agent) };
}

function plainAgent(agent: AgentRef): Omit<AgentRef, "label"> {
  const { label: _label, ...rest } = agent;
  return rest;
}

export type WorkflowAgentView = {
  agent: string;
  harness: string;
  model: string;
  effort: string | null;
  contexts: string[];
};

export type WorkflowCandidateView = WorkflowAgentView & {
  slot: string;
};

export type WorkflowStageView = {
  phase: Phase;
  rubric: string;
  candidates: WorkflowCandidateView[];
  reviewer: WorkflowAgentView;
  reviewerFallback: WorkflowAgentView | null;
};

export type WorkflowView = {
  name: string;
  description: string;
  default: boolean;
  handoff: "automatic" | "manual";
  maxReviewAttempts: number;
  enabledThrough: Phase;
  stages: WorkflowStageView[];
};

export type WorkflowsView = {
  default: string;
  workflows: WorkflowView[];
};

function agentView(ref: AgentRef): WorkflowAgentView {
  return {
    agent: ref.agent,
    harness: ref.harness,
    model: ref.model,
    effort: ref.effort,
    contexts: [...ref.contexts],
  };
}

/** Read-only workflow catalog derived from omnipatrol.yaml, without filesystem paths or secrets. */
export function workflowsView(config: {
  defaultWorkflow: string;
  workflows: Record<string, WorkflowConfig>;
}): WorkflowsView {
  return {
    default: config.defaultWorkflow,
    workflows: Object.values(config.workflows).map((wf) => ({
      name: wf.name,
      description: wf.description,
      default: wf.default,
      handoff: wf.handoff,
      maxReviewAttempts: wf.max_review_attempts,
      enabledThrough: wf.enabled_through,
      stages: PHASES.map((phase) => {
        const stage = wf.stages[phase];
        return {
          phase,
          rubric: basename(stage.rubric).replace(/\.ya?ml$/i, ""),
          candidates: stage.candidates.map((candidate, index) => ({
            slot: SLOTS[index] ?? String(index),
            ...agentView(candidate),
          })),
          reviewer: agentView(stage.reviewer),
          reviewerFallback: stage.reviewer_fallback ? agentView(stage.reviewer_fallback) : null,
        };
      }),
    })),
  };
}
