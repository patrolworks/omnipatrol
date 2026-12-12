/** Default workflow presets and validation helpers for `lifecycle.configure`. */

import { z } from "zod";
import {
  ConfigError,
  codexReviewSchema,
  improveSchema,
  openCodeReviewSchema,
  type RepositoryBackend,
  repositoryBackend,
  reviewProvider,
} from "./load.ts";
import { validateWorkflowContexts, workflowSchema } from "./workflows.ts";

export const DEFAULT_WORKFLOWS = {
  default: {
    default: true,
    description: "Two candidates per phase, blind review.",
    handoff: "automatic",
    max_review_attempts: 3,
    max_infra_retries: 2,
    enabled_through: "Build",
    stages: {
      Spec: {
        candidates: [
          { agent: "patrol-workflow:analyst", harness: "pi", model: "kimi-k3.1-pro" },
          { agent: "patrol-workflow:analyst", harness: "claude", model: "claude-opus-5-5", effort: "high" },
        ],
        reviewer: {
          agent: "patrol-workflow:spec-reviewer",
          harness: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
        },
        reviewer_fallback: {
          agent: "patrol-workflow:spec-reviewer",
          harness: "opencode",
          model: "opencode-go/deepseek-v4.1-flash",
        },
        rubric: "rubrics/spec.yaml",
      },
      Plan: {
        candidates: [
          {
            agent: "patrol-workflow:architect",
            harness: "claude",
            model: "claude-opus-5-5",
            effort: "high",
            contexts: ["codebase", "memory"],
          },
          {
            agent: "patrol-workflow:architect",
            harness: "opencode",
            model: "opencode-go/deepseek-v4.1-flash",
            contexts: ["codebase"],
          },
        ],
        reviewer: {
          agent: "patrol-workflow:architecture-reviewer",
          harness: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
        },
        reviewer_fallback: {
          agent: "patrol-workflow:architecture-reviewer",
          harness: "pi",
          model: "kimi-k3.1-pro",
        },
        rubric: "rubrics/plan.yaml",
      },
      Build: {
        candidates: [
          {
            agent: "patrol-workflow:developer",
            harness: "opencode",
            model: "opencode-go/deepseek-v4.1-flash",
            contexts: ["codebase", "memory"],
          },
          {
            agent: "patrol-workflow:developer",
            harness: "claude",
            model: "claude-opus-5-5",
            effort: "high",
            contexts: ["codebase"],
          },
        ],
        reviewer: {
          agent: "patrol-workflow:code-reviewer",
          harness: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          contexts: ["impact"],
        },
        reviewer_fallback: {
          agent: "patrol-workflow:code-reviewer",
          harness: "pi",
          model: "kimi-k3.1-pro",
        },
        rubric: "rubrics/build.yaml",
      },
    },
  },
  fast: {
    description: "One candidate per phase, blind review.",
    handoff: "automatic",
    max_review_attempts: 3,
    max_infra_retries: 2,
    enabled_through: "Build",
    stages: {
      Spec: {
        candidates: [{ agent: "patrol-workflow:analyst", harness: "claude", model: "claude-opus-5-5", effort: "high" }],
        reviewer: {
          agent: "patrol-workflow:spec-reviewer",
          harness: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
        },
        reviewer_fallback: {
          agent: "patrol-workflow:spec-reviewer",
          harness: "pi",
          model: "kimi-k3.1-pro",
        },
        rubric: "rubrics/spec.yaml",
      },
      Plan: {
        candidates: [
          {
            agent: "patrol-workflow:architect",
            harness: "claude",
            model: "claude-opus-5-5",
            effort: "high",
            contexts: ["codebase", "memory"],
          },
        ],
        reviewer: {
          agent: "patrol-workflow:architecture-reviewer",
          harness: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
        },
        reviewer_fallback: {
          agent: "patrol-workflow:architecture-reviewer",
          harness: "pi",
          model: "kimi-k3.1-pro",
        },
        rubric: "rubrics/plan.yaml",
      },
      Build: {
        candidates: [
          {
            agent: "patrol-workflow:developer",
            harness: "claude",
            model: "claude-opus-5-5",
            effort: "high",
            contexts: ["codebase", "memory"],
          },
        ],
        reviewer: {
          agent: "patrol-workflow:code-reviewer",
          harness: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          contexts: ["impact"],
        },
        reviewer_fallback: {
          agent: "patrol-workflow:code-reviewer",
          harness: "pi",
          model: "kimi-k3.1-pro",
        },
        rubric: "rubrics/build.yaml",
      },
    },
  },
} as const;

const settingsRepoSchema = z.strictObject({
  backend: repositoryBackend.optional(),
  review: z.array(reviewProvider).optional(),
  improve: z.record(z.string(), z.unknown()).optional(),
});

const moduleSettingsSchema = z.strictObject({
  workflows: z.record(z.string(), workflowSchema).optional(),
  open_code_review: z.record(z.string(), z.unknown()).optional(),
  codex_review: z.record(z.string(), z.unknown()).optional(),
  repositories: z.record(z.string(), settingsRepoSchema).optional(),
});

export type ValidatedModuleSettings = {
  workflows?: Record<string, unknown>;
  open_code_review?: Record<string, unknown>;
  codex_review?: Record<string, unknown>;
  repositories?: Record<
    string,
    { backend?: RepositoryBackend; review?: ("open-code-review" | "codex-github")[]; improve?: Record<string, unknown> }
  >;
};

function formatSettingsError(prefix: string, error: z.ZodError): string {
  const [issue] = error.issues;
  if (!issue) return `${prefix}: invalid settings`;
  const parts = issue.path.map((segment) => String(segment));
  if (issue.code === "unrecognized_keys") {
    const keys = (issue as { keys?: unknown[] }).keys ?? [];
    const key = keys[0] !== undefined ? String(keys[0]) : "";
    const path = [prefix, ...parts, ...(key ? [key] : [])].join(".");
    return `${path}: unknown key`;
  }
  const path = [prefix, ...parts].join(".");
  return `${path}: ${issue.message}`;
}

function checkNestedStrict(schema: z.ZodType, value: unknown, prefix: string): Record<string, unknown> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ConfigError(formatSettingsError(prefix, parsed.error));
  return value as Record<string, unknown>;
}

/** Validates `ConfigureInput.settings` for `omnipatrol` without adding defaults prematurely. */
export function validateConfigureSettings(raw: unknown, knownRepos: readonly string[]): ValidatedModuleSettings {
  const parsed = moduleSettingsSchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(formatSettingsError("modules.omnipatrol", parsed.error));
  const input = raw as Record<string, unknown>;
  if (input.open_code_review !== undefined) {
    checkNestedStrict(openCodeReviewSchema, input.open_code_review, "modules.omnipatrol.open_code_review");
  }
  if (input.codex_review !== undefined) {
    checkNestedStrict(codexReviewSchema, input.codex_review, "modules.omnipatrol.codex_review");
  }
  if (input.workflows !== undefined) {
    const ctxParsed = z
      .record(z.string(), workflowSchema)
      .superRefine((wfs, ctx) => validateWorkflowContexts(wfs, ctx))
      .safeParse(input.workflows);
    if (!ctxParsed.success) throw new ConfigError(formatSettingsError("modules.omnipatrol.workflows", ctxParsed.error));
  }
  if (input.repositories !== undefined) {
    for (const [repo, entry] of Object.entries(input.repositories as Record<string, Record<string, unknown>>)) {
      if (!knownRepos.includes(repo)) {
        throw new ConfigError(`modules.omnipatrol.repositories.${repo}: repository is not configured in repositories`);
      }
      if (entry.improve !== undefined) {
        checkNestedStrict(improveSchema, entry.improve, `modules.omnipatrol.repositories.${repo}.improve`);
      }
    }
  }
  return input as ValidatedModuleSettings;
}
