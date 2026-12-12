import { expect, test } from "bun:test";
import type { TaskEnvelope } from "@omnipatrol/kernel";
import type { Persona } from "./index.ts";
import { taskText } from "./task.ts";

const sha = "a".repeat(64);
const git = "b".repeat(40);

function agent(harness: string): Persona {
  return {
    id: "patrol-workflow:developer",
    name: "developer",
    description: "Implements.",
    instructions: "You implement the approved plan and export a patch.",
    skills: [],
    harness,
    model: "model",
    effort: null,
    sha256: sha,
  };
}

const env: TaskEnvelope = {
  schema_version: 1,
  execution_id: "e-1",
  card_id: "P-1",
  generation: 1,
  stage: "build",
  attempt: 1,
  candidate: "A",
  issue: { number: 1, snapshot_sha256: sha },
  repository: { base_sha: git, expected_head_sha: git },
  profile: { name: "patrol-developer", sha256: sha },
  inputs: [],
  feedback: [],
  limits: { deadline_seconds: 60 },
};

test("a grok task writes comments and documentation in English", async () => {
  const text = taskText(agent("grok"), env, []);
  expect(text).toContain("Write code comments and documentation in English.");
  expect(taskText(agent("codex"), env, [])).not.toContain("Write code comments and documentation in English.");
});
