import { expect, test } from "bun:test";
import { IN_DIR, type LogFields } from "@omnipatrol/host";
import { sha256Hex } from "@omnipatrol/kernel";
import { ContextClient } from "../../host/src/contextpatrol/client.ts";
import example from "../../host/src/contextpatrol/contract/example.json";
import { type ContextRequest, renderContext } from "../../host/src/contextpatrol/contract/protocol.ts";
import { startStepContext } from "../../host/src/store/plan-context.ts";
import { BASE } from "./fakes/github.ts";
import { step } from "./fakes/runtime.ts";
import { C, removeWorld, stages, tempWorld } from "./world.ts";

const settings = {
  url: "https://example.test/mcp",
  secret_env: "PATROL_CONTEXT_TOKEN",
  timeout_ms: 1000,
  max_bytes: 12000,
};

/** Plan and Build candidates ask for codebase context. Reviewers do not. */
function codebaseStages(n = 1) {
  const base = stages(n);
  for (const phase of ["Plan", "Build"] as const) {
    base[phase].candidates = base[phase].candidates.map((candidate) => ({ ...candidate, contexts: ["codebase"] }));
  }
  return base;
}
const result = { ...example.response, commitSha: BASE };
const bytes = new TextEncoder().encode(renderContext(result));

test("default off, repository opt-in and explicit opt-out", async () => {
  const calls: string[] = [];
  for (const [enabled, override, expectQuery] of [
    [false, undefined, false],
    [false, true, true],
    [true, false, false],
  ] as const) {
    const listed =
      !enabled && override !== true
        ? undefined
        : override === true
          ? ["o/r"]
          : override === false
            ? ["o/s"]
            : ["o/r", "o/s"];
    const world = await tempWorld({
      ...(listed ? { context: { ...settings, repositories: listed } } : {}),
      stages: codebaseStages(),
      codeContext: {
        check: async () => null,
        query: async (req) => {
          calls.push(req.repository);
          return bytes;
        },
      },
    });
    try {
      await world.ready();
      expect(world.config.contextEnabled("o/s")).toBe(enabled);
      const plan = (await world.store.round(C, 1, "plan", 1))[0];
      expect(plan?.inputs.some((input) => input.kind === "codebase")).toBe(expectQuery);
      expect(world.pub.refreshed).toEqual(
        expectQuery
          ? [
              ["o/r", BASE],
              ["o/r", BASE],
            ]
          : [],
      );
    } finally {
      await removeWorld(world);
    }
  }
  expect(calls).toEqual(["o/r", "o/r"]);
});

test("Plan candidates and infrastructure retries pin one artifact across restarts", async () => {
  const requests: ContextRequest[] = [];
  const world = await tempWorld({
    candidates: 2,
    context: settings,
    stages: codebaseStages(2),
    script: { "plan:A": [step({ exit_code: 1 }), step()] },
    codeContext: {
      check: async () => null,
      query: async (request) => {
        requests.push(request);
        return bytes;
      },
    },
  });
  try {
    await world.start(1, { title: "Database visibility" });
    await world.until(async () => (await world.store.round(C, 1, "plan", 1)).length === 2);
    await world.reopen();
    await world.until(async () => (await world.item())?.state === "ready");
    const executions = await world.store.executions(C);
    const plans = executions.filter((row) => row.stage === "plan");
    expect(plans).toHaveLength(3);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ repository: "o/r", commitSha: BASE, maxBytes: 12000 });
    expect(requests[0]?.task).toContain("Database visibility");
    expect(requests[0]?.task).toContain("R1: it works");
    const ref = plans[0]?.inputs.find((input) => input.kind === "codebase");
    expect(ref).toMatchObject({ sha256: sha256Hex(bytes) });
    for (const row of plans) {
      expect(row.expected_head).toBe(BASE);
      expect(row.inputs.find((input) => input.kind === "codebase")).toEqual(ref);
      const box = world.rt.created.find((candidate) => candidate.name === row.sandbox);
      const data = box?.files.get(`${IN_DIR}/codebase.md`);
      if (row.started_at !== null) expect(sha256Hex(data ?? new Uint8Array())).toBe(ref?.sha256 ?? "");
    }
    for (const row of executions.filter((row) => row.stage !== "plan" && row.stage !== "build")) {
      expect(row.inputs.map((input) => input.kind)).toEqual(
        {
          spec: ["issue"],
          "spec-review": ["issue", "spec", "rubric"],
          "plan-review": ["spec", "plan", "rubric"],
          build: ["spec", "plan"],
          "build-review": ["spec", "plan", "build-report", "rubric", "diff", "checks"],
        }[row.stage as Exclude<typeof row.stage, "plan">],
      );
    }
  } finally {
    await removeWorld(world);
  }
});

for (const kind of [
  "configuration",
  "timeout",
  "mcp_error",
  "invalid_response",
  "too_large",
  "sha_mismatch",
  "empty",
] as const) {
  test(`Plan persists the ${kind} result and proceeds without context`, async () => {
    const logs: LogFields[] = [];
    const config = { ...settings, timeout_ms: kind === "timeout" ? 10 : 1000 };
    let calls = 0;
    const mock = (async (_url, init) => {
      calls++;
      if (kind === "timeout") await new Promise(() => {});
      const params = JSON.parse(String(init?.body)).params;
      const payload = { ...result, commitSha: params.arguments.commitSha };
      if (kind === "invalid_response") return new Response("bad json");
      if (kind === "mcp_error") return Response.json({ jsonrpc: "2.0", id: 1, error: { message: "PRIVATE" } });
      if (kind === "sha_mismatch") payload.commitSha = "0".repeat(40);
      if (kind === "empty") {
        payload.files = [];
        payload.imports = [];
      }
      if (kind === "too_large")
        payload.files = [{ path: "x.ts", language: "ts", references: [], excerpt: "🙂".repeat(4000) }];
      return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: payload } });
    }) as typeof fetch;
    const codeContext = new ContextClient(config, kind === "configuration" ? undefined : crypto.randomUUID(), mock);
    const world = await tempWorld({
      context: config,
      stages: codebaseStages(2),
      candidates: 2,
      max_active: 1,
      codeContext,
      log: {
        info: (name, fields) => {
          if (name === "contextpatrol.plan" && fields) logs.push(fields);
        },
        warn: () => {},
        error: () => {},
      },
    });
    try {
      await world.start();
      await world.until(async () => (await world.store.round(C, 1, "plan", 1)).length === 1);
      await world.reopen();
      await world.until(async () => (await world.item())?.state === "ready");
      const rows = await world.store.round(C, 1, "plan", 1);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.inputs.every((ref) => ref.kind !== "codebase"))).toBe(true);
      expect(
        await world.store.q.get(
          "SELECT outcome FROM step_contexts WHERE kind IN ('codebase', 'repo') AND stage = 'plan'",
        ),
      ).toEqual({
        outcome: kind === "empty" ? "empty" : "unavailable",
      });
      expect(calls).toBe(kind === "configuration" ? 0 : 2);
      expect(logs).toEqual([expect.objectContaining({ result: kind, latency_ms: expect.any(Number) })]);
      if (kind === "timeout") {
        expect(logs[0]).toEqual(
          expect.objectContaining({
            phase: "context_query",
            timeout_ms: 10,
            repo_wait_ms: expect.any(Number),
            mirror_refresh_ms: expect.any(Number),
            context_query_ms: expect.any(Number),
          }),
        );
      }
      expect(JSON.stringify(logs)).not.toContain("PRIVATE");
    } finally {
      await removeWorld(world);
    }
  });
}

test("an interrupted in-flight consultation leaves a durable fallback for the whole round", async () => {
  let calls = 0;
  const world = await tempWorld({
    context: settings,
    stages: codebaseStages(2),
    candidates: 2,
    codeContext: {
      check: async () => null,
      query: async () => {
        calls++;
        return bytes;
      },
    },
  });
  try {
    await world.start();
    await world.until(async () => (await world.item())?.cursor.stage === "plan");
    const item = await world.item();
    if (!item) throw new Error("missing Plan");
    expect(await world.store.round(C, item.generation, "plan", item.cursor.attempt)).toEqual([]);
    expect(await startStepContext(world.store, item, "plan", BASE, "codebase", "unavailable")).toBe(true);
    await world.reopen();
    await world.until(async () => (await world.item())?.state === "ready");
    expect(calls).toBe(1);
    expect((await world.store.round(C, 1, "plan", 1)).map((row) => row.inputs.map((ref) => ref.kind))).toEqual([
      ["issue", "spec"],
      ["issue", "spec"],
    ]);
  } finally {
    await removeWorld(world);
  }
});

test("a stalled mirror refresh releases the repository lock at the Plan deadline", async () => {
  const logs: LogFields[] = [];
  const world = await tempWorld({
    context: { ...settings, timeout_ms: 10 },
    stages: codebaseStages(),
    log: {
      info: (name, fields) => {
        if (name === "contextpatrol.plan" && fields) logs.push(fields);
      },
      warn: () => {},
      error: () => {},
    },
    codeContext: {
      check: async () => null,
      query: async () => {
        throw new Error("unexpected query");
      },
    },
  });
  world.pub.refreshContextMirror = () => new Promise(() => {});
  try {
    await world.start();
    await world.until(async () => (await world.store.round(C, 1, "plan", 1)).length === 1);
    const tail = world.rec.repoTails.get("o/r") ?? Promise.resolve();
    expect(await Promise.race([tail.then(() => true), Bun.sleep(100).then(() => false)])).toBe(true);
    expect(
      await world.store.q.get(
        "SELECT outcome FROM step_contexts WHERE kind IN ('codebase', 'repo') AND stage = 'plan'",
      ),
    ).toEqual({
      outcome: "unavailable",
    });
    expect(logs).toEqual([
      expect.objectContaining({
        result: "timeout",
        phase: "mirror_refresh",
        repo_wait_ms: expect.any(Number),
        mirror_refresh_ms: expect.any(Number),
      }),
    ]);
  } finally {
    await removeWorld(world);
  }
});

test("Build shares context for its checkout and persists it across restart", async () => {
  const requests: ContextRequest[] = [];
  const world = await tempWorld({
    candidates: 2,
    context: settings,
    stages: codebaseStages(2),
    script: { "build:A": [step({ exit_code: 1 }), step()] },
    codeContext: {
      check: async () => null,
      query: async (request) => {
        requests.push(request);
        return bytes;
      },
    },
  });
  try {
    await world.start();
    await world.until(async () => (await world.store.round(C, 1, "build", 1)).length === 2);
    await world.reopen();
    await world.until(async () => (await world.item())?.state === "ready");
    const build = await world.store.round(C, 1, "build", 1);
    expect(build).toHaveLength(3);
    const refs = build.map((row) => row.inputs.find((input) => input.kind === "codebase"));
    expect(refs[0]).toBeDefined();
    expect(refs.every((ref) => ref?.id === refs[0]?.id)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.commitSha).toBe(BASE);
    expect(requests[1]?.task).toContain("R1: it works");
    for (const row of build) {
      expect(row.expected_head).toBe(BASE);
      if (row.started_at !== null) {
        const box = world.rt.created.find((candidate) => candidate.name === row.sandbox);
        expect(sha256Hex(box?.files.get(`${IN_DIR}/codebase.md`) ?? new Uint8Array())).toBe(refs[0]?.sha256 ?? "");
      }
    }
  } finally {
    await removeWorld(world);
  }
});

test("Build context uses each candidate's checkout SHA on a rework round", async () => {
  const requests: ContextRequest[] = [];
  const world = await tempWorld({
    candidates: 2,
    context: settings,
    stages: codebaseStages(2),
    codeContext: {
      check: async () => null,
      query: async (request) => {
        requests.push(request);
        return new TextEncoder().encode(request.commitSha);
      },
    },
    script: {
      "build-review:A": [step({ scores: { correctness: 0 } }), step()],
      "build-review:B": [step({ scores: { correctness: 0 } }), step()],
    },
  });
  try {
    await world.start();
    await world.until(async () => (await world.store.round(C, 1, "build", 2)).length === 2);
    const second = await world.store.round(C, 1, "build", 2);
    expect(new Set(second.map((row) => row.expected_head)).size).toBe(2);
    for (const row of second) {
      expect(requests.some((request) => request.commitSha === row.expected_head)).toBe(true);
      const ref = row.inputs.find((input) => input.kind === "codebase");
      expect(ref).toBeDefined();
      expect(new TextDecoder().decode((await world.store.getArtifact(ref?.id ?? "")).data)).toBe(
        row.expected_head ?? "",
      );
    }
  } finally {
    await removeWorld(world);
  }
});

test("Build continues and records an unavailable context once per checkout", async () => {
  let calls = 0;
  const world = await tempWorld({
    candidates: 2,
    context: settings,
    stages: codebaseStages(2),
    codeContext: {
      check: async () => null,
      query: async (request) => {
        calls++;
        if (calls === 1) return bytes;
        expect(request.commitSha).toBe(BASE);
        throw new Error("service unavailable");
      },
    },
  });
  try {
    await world.ready();
    const build = await world.store.round(C, 1, "build", 1);
    expect(build).toHaveLength(2);
    expect(build.every((row) => row.inputs.every((input) => input.kind !== "codebase"))).toBe(true);
    expect(calls).toBe(2);
    expect(
      await world.store.q.get(
        "SELECT outcome FROM step_contexts WHERE kind IN ('codebase', 'repo') AND stage = 'build'",
      ),
    ).toEqual({
      outcome: "unavailable",
    });
  } finally {
    await removeWorld(world);
  }
});

test("Plan and Build compare candidates with and without context in the same round, including after restart", async () => {
  const config = stages(2);
  for (const phase of ["Plan", "Build"] as const) {
    const first = config[phase]?.candidates[0];
    const second = config[phase]?.candidates[1];
    if (!first || !second) throw new Error("candidate missing");
    Object.assign(first, { contexts: [] });
    Object.assign(second, { ...first, contexts: ["codebase"] });
  }
  let calls = 0;
  const world = await tempWorld({
    stages: config,
    context: settings,
    max_active: 1,
    codeContext: {
      check: async () => null,
      query: async () => {
        calls++;
        return bytes;
      },
    },
  });
  try {
    await world.start();
    await world.until(async () => (await world.store.round(C, 1, "plan", 1)).some((row) => row.slot === "A"));
    await world.reopen();
    await world.until(async () => (await world.store.round(C, 1, "build", 1)).some((row) => row.slot === "A"));
    await world.reopen();
    await world.until(async () => (await world.item())?.state === "ready");
    for (const stage of ["plan", "build"] as const) {
      const rows = await world.store.round(C, 1, stage, 1);
      const without = rows.find((row) => row.slot === "A");
      const withContext = rows.find((row) => row.slot === "B");
      expect(without?.inputs.some((input) => input.kind === "codebase")).toBe(false);
      expect(withContext?.inputs.some((input) => input.kind === "codebase")).toBe(true);
      expect(without?.harness).toBe(withContext?.harness);
      expect(without?.model).toBe(withContext?.model);
      expect(without?.expected_head).toBe(withContext?.expected_head);
    }
    expect(calls).toBe(2);
  } finally {
    await removeWorld(world);
  }
});

test("no ContextPatrol query occurs when every Plan and Build candidate opts out", async () => {
  const config = stages(2);
  for (const phase of ["Plan", "Build"] as const) {
    for (const candidate of config[phase]?.candidates ?? []) Object.assign(candidate, { contexts: [] });
  }
  let calls = 0;
  const world = await tempWorld({
    stages: config,
    context: settings,
    codeContext: {
      check: async () => null,
      query: async () => {
        calls++;
        return bytes;
      },
    },
  });
  try {
    await world.ready();
    expect(calls).toBe(0);
    for (const stage of ["plan", "build"] as const) {
      const rows = await world.store.round(C, 1, stage, 1);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.inputs.every((input) => input.kind !== "codebase"))).toBe(true);
    }
  } finally {
    await removeWorld(world);
  }
});
