import { expect, test } from "bun:test";
import { IN_DIR } from "@omnipatrol/host";
import { sha256Hex } from "@omnipatrol/kernel";
import { ContextFailure } from "../../host/src/contextpatrol/client.ts";
import { BASE } from "./fakes/github.ts";
import { FakeMemory } from "./fakes/memory.ts";
import { step } from "./fakes/runtime.ts";
import { C, removeWorld, stages, tempWorld } from "./world.ts";

const settings = {
  enabled: true,
  url: "https://example.test/mcp",
  secret_env: "PATROL_CONTEXT_TOKEN",
  timeout_ms: 1000,
  max_bytes: 12000,
};
const codebase = new TextEncoder().encode("# index\nrelevant code");
const repository = new TextEncoder().encode("# repository\nsnapshot");

type Calls = { codebase: string[]; repo: string[] };

function fakeContext(calls: Calls, overrides: { repository?: () => Promise<Uint8Array | null> } = {}) {
  return {
    check: async () => null,
    query: async (request: { repository: string; commitSha: string }) => {
      calls.codebase.push(`${request.repository}@${request.commitSha}`);
      return codebase;
    },
    repository:
      overrides.repository ??
      (async (request: { repository: string; commitSha: string }) => {
        calls.repo.push(`${request.repository}@${request.commitSha}`);
        return repository;
      }),
  };
}

/** Replace one stage's candidate/reviewer context selection. */
function typed(base: ReturnType<typeof stages>, phase: "Spec" | "Plan" | "Build", patch: Record<string, unknown>) {
  return { ...base, [phase]: { ...base[phase], ...patch } };
}

test("explicit contexts drive candidates and reviewers per stage, and [] means none", async () => {
  const calls: Calls = { codebase: [], repo: [] };
  const base = stages(1);
  const memory = new FakeMemory();
  const world = await tempWorld({
    context: settings,
    memory,
    codeContext: fakeContext(calls),
    stages: typed(
      typed(
        typed(base, "Spec", {
          candidates: [{ ...base.Spec.candidates[0], contexts: [] }],
          reviewer: { ...base.Spec.reviewer, contexts: ["repo"] },
        }),
        "Plan",
        {
          candidates: [{ ...base.Plan.candidates[0], contexts: ["codebase"] }],
          reviewer: { ...base.Plan.reviewer, contexts: ["codebase"] },
        },
      ),
      "Build",
      {
        candidates: [{ ...base.Build.candidates[0], contexts: ["repo"] }],
        reviewer: { ...base.Build.reviewer, contexts: [] },
      },
    ),
  });
  try {
    await world.ready();
    const kinds = async (stage: string) =>
      (await world.store.round(C, 1, stage as never, 1))[0]?.inputs.map((input) => input.kind) ?? [];

    // An empty list wins over what the protocol fills in: no memory, no context at Spec.
    expect(await kinds("spec")).toEqual(["issue"]);
    // Reviewers can select their own typed sources.
    expect(await kinds("spec-review")).toEqual(["issue", "spec", "repo", "rubric"]);
    expect(await kinds("plan")).toEqual(["issue", "spec", "codebase"]);
    expect(await kinds("plan-review")).toEqual(["spec", "plan", "codebase", "rubric"]);
    expect(await kinds("build")).toEqual(["spec", "plan", "repo"]);
    expect(await kinds("build-review")).toEqual(["spec", "plan", "build-report", "rubric", "diff", "checks"]);

    // The dispatch stage is the key, including review stages.
    expect(
      await world.store.q.all(
        "SELECT stage, kind, outcome FROM step_contexts WHERE kind IN ('codebase', 'repo') ORDER BY stage",
      ),
    ).toEqual([
      { stage: "build", kind: "repo", outcome: "ready" },
      { stage: "plan", kind: "codebase", outcome: "ready" },
      { stage: "plan-review", kind: "codebase", outcome: "ready" },
      { stage: "spec-review", kind: "repo", outcome: "ready" },
    ]);

    // codebase goes through get_codebase and repo through get_documentation.
    expect(calls.codebase).toEqual([`o/r@${BASE}`, `o/r@${BASE}`]);
    expect(calls.repo).toEqual([`o/r@${BASE}`, `o/r@${BASE}`]);

    const plan = (await world.store.round(C, 1, "plan", 1))[0];
    const codebaseRef = plan?.inputs.find((input) => input.kind === "codebase");
    const box = world.rt.created.find((candidate) => candidate.name === plan?.sandbox);
    expect(sha256Hex(box?.files.get(`${IN_DIR}/codebase.md`) ?? new Uint8Array())).toBe(codebaseRef?.sha256 ?? "");

    const build = (await world.store.round(C, 1, "build", 1))[0];
    const repoRef = build?.inputs.find((input) => input.kind === "repo");
    const buildBox = world.rt.created.find((candidate) => candidate.name === build?.sandbox);
    expect(sha256Hex(buildBox?.files.get(`${IN_DIR}/repo.md`) ?? new Uint8Array())).toBe(repoRef?.sha256 ?? "");
  } finally {
    await removeWorld(world);
  }
});

test("step context pins one artifact per stage, attempt and checkout across restarts", async () => {
  const calls: Calls = { codebase: [], repo: [] };
  const base = stages(2);
  const world = await tempWorld({
    context: settings,
    codeContext: fakeContext(calls),
    stages: typed(
      typed(base, "Plan", {
        candidates: base.Plan.candidates.map((candidate) => ({ ...candidate, contexts: ["codebase"] })),
      }),
      "Build",
      {
        candidates: base.Build.candidates.map((candidate) => ({ ...candidate, contexts: ["codebase"] })),
      },
    ),
  });
  try {
    await world.start(1, { title: "Typed context pinning" });
    await world.until(async () => (await world.store.round(C, 1, "plan", 1)).length === 2);
    await world.reopen();
    await world.until(async () => (await world.item())?.state === "ready");

    // One query for the two Plan candidates and one for the two Build candidates.
    expect(calls.codebase).toEqual([`o/r@${BASE}`, `o/r@${BASE}`]);
    const rows = (await world.store.q.all(
      "SELECT stage, kind, outcome FROM step_contexts WHERE kind IN ('codebase', 'repo') ORDER BY stage",
    )) as {
      stage: string;
      kind: string;
      outcome: string;
    }[];
    expect(rows).toEqual([
      { stage: "build", kind: "codebase", outcome: "ready" },
      { stage: "plan", kind: "codebase", outcome: "ready" },
    ]);
    for (const stage of ["plan", "build"] as const) {
      const executions = await world.store.round(C, 1, stage, 1);
      const refs = executions.map((row) => row.inputs.find((input) => input.kind === "codebase"));
      expect(refs[0]).toBeDefined();
      expect(refs.every((ref) => ref?.id === refs[0]?.id)).toBe(true);
    }
  } finally {
    await removeWorld(world);
  }
});

test("each Build checkout SHA gets its own artifact on a rework round", async () => {
  const calls: Calls = { codebase: [], repo: [] };
  const base = stages(2);
  const noContext = { contexts: [] as string[] };
  const world = await tempWorld({
    context: settings,
    script: {
      "build-review:A": [step({ scores: { correctness: 0 } }), step()],
      "build-review:B": [step({ scores: { correctness: 0 } }), step()],
    },
    codeContext: fakeContext(calls),
    stages: typed(
      typed(base, "Plan", {
        candidates: base.Plan.candidates.map((candidate) => ({ ...candidate, ...noContext })),
        reviewer: { ...base.Plan.reviewer, ...noContext },
      }),
      "Build",
      {
        candidates: base.Build.candidates.map((candidate) => ({ ...candidate, contexts: ["codebase"] })),
      },
    ),
  });
  try {
    await world.start();
    await world.until(async () => (await world.store.round(C, 1, "build", 2)).length === 2);
    const second = await world.store.round(C, 1, "build", 2);
    expect(new Set(second.map((row) => row.expected_head)).size).toBe(2);
    for (const row of second) {
      expect(calls.codebase).toContain(`o/r@${row.expected_head}`);
      const ref = row.inputs.find((input) => input.kind === "codebase");
      expect(ref).toBeDefined();
    }
    // Attempt 1 shares one checkout; attempt 2 has one artifact per checkout.
    const rows = (await world.store.q.all(
      "SELECT attempt, commit_sha, outcome FROM step_contexts WHERE kind IN ('codebase', 'repo') ORDER BY attempt, commit_sha",
    )) as { attempt: number; commit_sha: string; outcome: string }[];
    expect(rows.every((row) => row.outcome === "ready")).toBe(true);
    expect(new Set(rows.map((row) => `${row.attempt}:${row.commit_sha}`)).size).toBe(rows.length);
    expect(calls.codebase.length).toBe(rows.length);
  } finally {
    await removeWorld(world);
  }
});

test("a disabled context is recorded and adds nothing", async () => {
  const calls: Calls = { codebase: [], repo: [] };
  const base = stages(1);
  const world = await tempWorld({
    codeContext: fakeContext(calls),
    stages: typed(base, "Plan", {
      candidates: [{ ...base.Plan.candidates[0], contexts: ["codebase"] }],
    }),
  });
  try {
    await world.ready();
    expect(calls.codebase).toEqual([]);
    expect((await world.store.round(C, 1, "plan", 1))[0]?.inputs.some((input) => input.kind === "codebase")).toBe(
      false,
    );
    expect(await world.store.q.get("SELECT outcome FROM step_contexts WHERE kind IN ('codebase', 'repo')")).toEqual({
      outcome: "disabled",
    });
  } finally {
    await removeWorld(world);
  }
});

test("an unusable repository snapshot leaves the step without context", async () => {
  const calls: Calls = { codebase: [], repo: [] };
  const base = stages(1);
  const world = await tempWorld({
    context: settings,
    codeContext: fakeContext(calls, { repository: async () => Promise.reject(new ContextFailure("sha_mismatch")) }),
    stages: typed(base, "Plan", {
      candidates: [{ ...base.Plan.candidates[0], contexts: ["repo"] }],
    }),
  });
  try {
    await world.ready();
    expect((await world.store.round(C, 1, "plan", 1))[0]?.inputs.some((input) => input.kind === "repo")).toBe(false);
    expect(
      await world.store.q.all("SELECT kind, outcome FROM step_contexts WHERE kind IN ('codebase', 'repo')"),
    ).toEqual([{ kind: "repo", outcome: "unavailable" }]);
    expect((await world.item())?.state).toBe("ready");
  } finally {
    await removeWorld(world);
  }
});
