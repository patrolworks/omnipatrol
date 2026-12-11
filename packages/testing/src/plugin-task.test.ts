import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentRef } from "@omnipatrol/config";
import { createLogger, LogQueue } from "@omnipatrol/host";
import type { TaskEnvelope } from "@omnipatrol/kernel";
import { loadPlugins, normalizeSkillsUsed, resolvePersona, taskText } from "../../host/src/plugin/index.ts";
import { step } from "./fakes/runtime.ts";
import { C, removeWorld, tempWorld } from "./world.ts";

const ROOT = join(import.meta.dir, "../../..");
const ref = (agent: string): AgentRef =>
  ({ agent, harness: "pi", model: "m", effort: null, contexts: [], label: "pi/m" }) as AgentRef;
const persona = () => resolvePersona(loadPlugins(ROOT, ["plugins/patrol-workflow"]), ref("patrol-workflow:developer"));

const sha = "a".repeat(64);
const git = "b".repeat(40);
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
  profile: { name: "patrol-workflow:developer", sha256: sha },
  inputs: [],
  feedback: [],
  limits: { deadline_seconds: 60 },
};

test("task.md carries the persona AGENTS.md and a skill index, not skill bodies", async () => {
  const p = persona();
  const text = taskText(p, env, [["spec.md", sha]], null);
  expect(text).toContain(p.instructions);
  expect(text).toContain("## Skills");
  const line = p.skills[0];
  expect(text).toContain(
    `- ${line?.plugin}:${line?.name}: ${line?.description} (/sandbox/patrol/skills/${line?.plugin}/${line?.name}/SKILL.md)`,
  );
  expect(text).toContain(
    "Before each part of the work, read the SKILL.md of every skill whose description matches it, and follow it. " +
      "List the skills you read in `skills_used`, by their full name.",
  );
  // A line that is in the SKILL.md body only.
  expect(text).not.toContain("git diff --cached --binary HEAD");
  const order = ["# Task:", p.instructions, "## Input files", "## Skills", "## Task envelope"].map((part) =>
    text.indexOf(part),
  );
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(order.every((index) => index >= 0)).toBe(true);
});

test("bundle files are staged under /sandbox/patrol/skills/<plugin>/<skill>", async () => {
  const world = await tempWorld();
  try {
    await world.start();
    await world.until(() => world.rt.stages().includes("spec"));
    const staged = [...world.rt.created.flatMap((sandbox) => [...sandbox.files.keys()])].filter((path) =>
      path.startsWith("/sandbox/patrol/skills/"),
    );
    expect(staged).toContain("/sandbox/patrol/skills/patrol-workflow/specification/SKILL.md");
    const task = world.rt.created
      .flatMap((sandbox) => [...sandbox.files.entries()])
      .find(([path]) => path === "/sandbox/patrol/in/task.md");
    expect(new TextDecoder().decode(task?.[1])).toContain(
      "/sandbox/patrol/skills/patrol-workflow/specification/SKILL.md",
    );
  } finally {
    await removeWorld(world);
  }
});

test("skills_used keeps known names once, qualifies short ones and reports unknown ones", async () => {
  const bundle = ["patrol-workflow:implementation", "patrol-workflow:test-strategy", "other:test-strategy"];
  expect(
    normalizeSkillsUsed(
      [
        "implementation",
        "patrol-workflow:implementation",
        "invented",
        "",
        "test-strategy",
        "other:test-strategy",
        "invented",
      ],
      bundle,
    ),
  ).toEqual({
    used: ["other:test-strategy", "patrol-workflow:implementation"],
    unknown: ["invented", "test-strategy"],
  });
  expect(normalizeSkillsUsed([], bundle)).toEqual({ used: [], unknown: [] });

  const queue = new LogQueue();
  const world = await tempWorld({
    log: createLogger(() => {}, queue),
    script: { spec: [step({ skills: ["specification", "ghost-skill", "patrol-workflow:specification"] })] },
  });
  try {
    await world.start();
    await world.until(() => world.rt.stages().includes("spec-review"));
    const spec = (await world.store.executions(C)).find((row) => row.stage === "spec");
    expect(spec?.state).toBe("accepted");
    expect(spec?.skills_used).toEqual(["patrol-workflow:specification"]);
    const events = queue.take().map((entry) => JSON.stringify(entry.record));
    expect(events.some((text) => text.includes("execution.skills_unknown") && text.includes("ghost-skill"))).toBe(true);
  } finally {
    await removeWorld(world);
  }
});
