import { expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "@omnipatrol/config";
import { type WorkflowsView, workflowsView } from "../index.ts";

const EXAMPLE_ROOT = join(import.meta.dir, "../../../..");

const CONTRACT_FIXTURE: WorkflowsView = {
  default: "default",
  workflows: [
    {
      name: "default",
      description: "Two candidates per phase, blind review.",
      default: true,
      handoff: "automatic",
      maxReviewAttempts: 3,
      enabledThrough: "Build",
      stages: [
        {
          phase: "Spec",
          rubric: "spec",
          candidates: [
            {
              slot: "A",
              agent: "patrol-workflow:analyst",
              harness: "pi",
              model: "kimi-k3.1-pro",
              effort: null,
              contexts: [],
            },
            {
              slot: "B",
              agent: "patrol-workflow:analyst",
              harness: "claude",
              model: "claude-opus-5-5",
              effort: "high",
              contexts: [],
            },
          ],
          reviewer: {
            agent: "patrol-workflow:spec-reviewer",
            harness: "codex",
            model: "gpt-6.2-sol",
            effort: "high",
            contexts: [],
          },
          reviewerFallback: {
            agent: "patrol-workflow:spec-reviewer",
            harness: "opencode",
            model: "opencode-go/deepseek-v4.1-flash",
            effort: null,
            contexts: [],
          },
        },
        {
          phase: "Plan",
          rubric: "plan",
          candidates: [
            {
              slot: "A",
              agent: "patrol-workflow:architect",
              harness: "claude",
              model: "claude-opus-5-5",
              effort: "high",
              contexts: ["codebase", "memory"],
            },
            {
              slot: "B",
              agent: "patrol-workflow:architect",
              harness: "opencode",
              model: "opencode-go/deepseek-v4.1-flash",
              effort: null,
              contexts: ["codebase"],
            },
          ],
          reviewer: {
            agent: "patrol-workflow:architecture-reviewer",
            harness: "codex",
            model: "gpt-6.2-sol",
            effort: "high",
            contexts: [],
          },
          reviewerFallback: {
            agent: "patrol-workflow:architecture-reviewer",
            harness: "pi",
            model: "kimi-k3.1-pro",
            effort: null,
            contexts: [],
          },
        },
        {
          phase: "Build",
          rubric: "build",
          candidates: [
            {
              slot: "A",
              agent: "patrol-workflow:developer",
              harness: "opencode",
              model: "opencode-go/deepseek-v4.1-flash",
              effort: null,
              contexts: ["codebase", "memory"],
            },
            {
              slot: "B",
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
          reviewerFallback: {
            agent: "patrol-workflow:code-reviewer",
            harness: "pi",
            model: "kimi-k3.1-pro",
            effort: null,
            contexts: [],
          },
        },
      ],
    },
    {
      name: "fast",
      description: "One candidate per phase, blind review.",
      default: false,
      handoff: "automatic",
      maxReviewAttempts: 3,
      enabledThrough: "Build",
      stages: [
        {
          phase: "Spec",
          rubric: "spec",
          candidates: [
            {
              slot: "A",
              agent: "patrol-workflow:analyst",
              harness: "claude",
              model: "claude-opus-5-5",
              effort: "high",
              contexts: [],
            },
          ],
          reviewer: {
            agent: "patrol-workflow:spec-reviewer",
            harness: "codex",
            model: "gpt-6.2-sol",
            effort: "high",
            contexts: [],
          },
          reviewerFallback: {
            agent: "patrol-workflow:spec-reviewer",
            harness: "pi",
            model: "kimi-k3.1-pro",
            effort: null,
            contexts: [],
          },
        },
        {
          phase: "Plan",
          rubric: "plan",
          candidates: [
            {
              slot: "A",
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
            contexts: [],
          },
          reviewerFallback: {
            agent: "patrol-workflow:architecture-reviewer",
            harness: "pi",
            model: "kimi-k3.1-pro",
            effort: null,
            contexts: [],
          },
        },
        {
          phase: "Build",
          rubric: "build",
          candidates: [
            {
              slot: "A",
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
          reviewerFallback: {
            agent: "patrol-workflow:code-reviewer",
            harness: "pi",
            model: "kimi-k3.1-pro",
            effort: null,
            contexts: [],
          },
        },
      ],
    },
  ],
};

test("workflowsView matches the API contract fixture without machine paths or secrets", async () => {
  const config = loadConfig(join(EXAMPLE_ROOT, "omnipatrol.example.yaml"));
  const view = workflowsView(config);
  expect(view).toEqual(CONTRACT_FIXTURE);
  const serialized = JSON.stringify(view);
  expect(serialized).not.toContain(config.root);
  expect(serialized).not.toContain(config.runtime.state_dir);
  expect(serialized).not.toContain("rubrics/");
  expect(serialized).not.toContain(".yaml");
  expect(serialized).not.toContain("plugins/");
  expect(serialized).not.toContain("token");
});
