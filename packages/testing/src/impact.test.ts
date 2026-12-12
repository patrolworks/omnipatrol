import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextClient, ContextFailure } from "../../host/src/contextpatrol/client.ts";
import { mirrorPath } from "../../host/src/contextpatrol/contract/protocol.ts";
import { GitPublisher } from "../../host/src/git/publisher.ts";
import { stepContext } from "../../host/src/reconcile/step-context.ts";
import { newArtifact } from "../../host/src/store/rows.ts";
import { C, removeWorld, stages, tempWorld } from "./world.ts";

const settings = {
  enabled: true,
  url: "https://example.test/mcp",
  secret_env: "PATROL_CONTEXT_TOKEN",
  timeout_ms: 1000,
  max_bytes: 12000,
};
const text = (data: Uint8Array | undefined) => new TextDecoder().decode(data ?? new Uint8Array());
const encode = (value: string) => new TextEncoder().encode(value);

type Asked = { profile: string; commitSha: string; task: string };

/** A context service that records each request and answers with a small index. */
function service(asked: Asked[], overrides: { query?: () => Promise<Uint8Array | null> } = {}) {
  return {
    check: async () => null,
    query: async (request: Asked) => {
      asked.push({ profile: request.profile, commitSha: request.commitSha, task: request.task });
      return overrides.query ? overrides.query() : encode(`# index (${request.profile})\nrelevant code`);
    },
  };
}

/** Build: the producer asks for the codebase, the reviewer for the impact of the candidate. */
function build(base: ReturnType<typeof stages>, producer: string[], reviewer: string[]) {
  const phase = base.Build;
  if (!phase) throw new Error("missing Build stage");
  return {
    ...base,
    Build: {
      ...phase,
      candidates: phase.candidates.map((candidate) => ({ ...candidate, contexts: producer })),
      reviewer: { ...phase.reviewer, contexts: reviewer },
    },
  };
}

test("codebase asks profile implementation", async () => {
  const asked: Asked[] = [];
  const world = await tempWorld({
    context: settings,
    codeContext: service(asked),
    stages: build(stages(1), ["codebase"], []),
  });
  try {
    await world.ready();
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((request) => request.profile === "implementation")).toBe(true);
  } finally {
    await removeWorld(world);
  }
});

test("the build reviewer with impact gets a review-profile context at the candidate sha", async () => {
  const asked: Asked[] = [];
  const world = await tempWorld({
    context: settings,
    codeContext: service(asked),
    stages: build(stages(1), [], ["impact"]),
  });
  try {
    await world.ready();
    const producer = (await world.store.executions(C)).find((row) => row.stage === "build");
    expect(producer?.candidate_sha).toBeTruthy();
    expect(asked.map((request) => [request.profile, request.commitSha])).toEqual([
      ["review", producer?.candidate_sha as string],
    ]);
    const given = text(world.rt.given("build-review")["impact.md"]);
    expect(given).toContain("# index (review)");
    expect(text(world.rt.given("build-review")["task.md"])).toContain("impact.md");
    // The task of the query is the approved Spec and the build report of the candidate.
    expect(asked[0]?.task).toContain("built and tested");
    const review = (await world.store.executions(C)).find((row) => row.stage === "build-review");
    expect(review?.inputs.some((input) => input.kind === "impact")).toBe(true);
    expect(
      (await world.store.executions(C))
        .find((row) => row.stage === "spec-review")
        ?.inputs.some((i) => i.kind === "impact"),
    ).toBe(false);
  } finally {
    await removeWorld(world);
  }
});

test("two build reviewers of the same candidate share the impact artifact", async () => {
  const asked: Asked[] = [];
  const world = await tempWorld({ context: settings, codeContext: service(asked) });
  try {
    await world.ready();
    const card = await world.item();
    if (!card) throw new Error("missing card");
    const sha = "c".repeat(40);
    const sources = [
      newArtifact(C, null, "spec", encode("spec")),
      newArtifact(C, null, "build-report", encode("report")),
    ];
    const review = { ...card, cursor: { stage: "build-review" as const, attempt: 1 } };
    const [first, second] = await Promise.all([
      stepContext(world.rec, review, "build-review", sha, "impact", sources),
      stepContext(world.rec, review, "build-review", sha, "impact", sources),
    ]);
    expect(first?.artifact_id).toBeDefined();
    expect(second?.artifact_id).toBe(first?.artifact_id);
    expect(asked.filter((request) => request.commitSha === sha).length).toBe(1);
    expect(asked.find((request) => request.commitSha === sha)?.profile).toBe("review");
  } finally {
    await removeWorld(world);
  }
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("a local repository refreshes its mirror at the contract path", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "patrol-local-mirror-"));
  dirs.push(tmp);
  const tree = join(tmp, "work");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", tree, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
      encoding: "utf8",
    }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", tree]);
  writeFileSync(join(tree, "Main.java"), "class Main {}\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  const sha = git("rev-parse", "HEAD");
  const mirrors = join(tmp, "mirrors");
  const publisher = new GitPublisher(
    {} as never,
    mirrors,
    async () => "",
    { name: "Patrol", email: "patrol@example.com" },
    () => tree,
  );
  await publisher.refreshContextMirror("o/r", sha, AbortSignal.timeout(5000));
  const mirror = mirrorPath(mirrors, "o/r");
  expect(mirror).toBe(join(mirrors, "o__r.git"));
  expect(execFileSync("git", ["--git-dir", mirror, "show", `${sha}:Main.java`], { encoding: "utf8" })).toBe(
    "class Main {}\n",
  );
});

test("contextpatrol down pins unavailable and the review proceeds", async () => {
  const asked: Asked[] = [];
  const down = service(asked, {
    query: async () => {
      throw new ContextFailure("mcp_error");
    },
  });
  const world = await tempWorld({ context: settings, codeContext: down, stages: build(stages(1), [], ["impact"]) });
  try {
    await world.ready();
    expect(await world.store.q.all("SELECT outcome FROM step_contexts WHERE kind = 'impact'")).toEqual([
      { outcome: "unavailable" },
    ]);
    const review = (await world.store.executions(C)).find((row) => row.stage === "build-review");
    expect(review?.state).toBe("accepted");
    expect(review?.inputs.some((input) => input.kind === "impact")).toBe(false);
    expect(Object.keys(world.rt.given("build-review"))).not.toContain("impact.md");
  } finally {
    await removeWorld(world);
  }
});

test("context.md states lexical-only coverage for a java repository, impact included", async () => {
  const answer = (commitSha: string) => ({
    commitSha,
    files: [{ path: "src/Main.java", language: "java", references: [], excerpt: "class Main {}" }],
    imports: [],
    truncated: false,
    coverage: { graph: [], lexical: ["java"] },
  });
  const mock = (async (_url, init) => {
    const params = JSON.parse(String(init?.body)).params;
    return Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { structuredContent: answer(params.arguments.commitSha) },
    });
  }) as typeof fetch;
  const world = await tempWorld({
    context: settings,
    codeContext: new ContextClient(settings, "token", mock),
    stages: build(stages(1), ["codebase"], ["impact"]),
  });
  try {
    await world.ready();
    expect(text(world.rt.given("build")["codebase.md"])).toContain("lexical only for java");
    const impact = text(world.rt.given("build-review")["impact.md"]);
    expect(impact).toContain("lexical only for java");
    expect(impact).toContain("src/Main.java");
  } finally {
    await removeWorld(world);
  }
});

test("disable_contexts: [impact] on a repository skips the impact query there and not elsewhere", async () => {
  const asked: Asked[] = [];
  const world = await tempWorld({
    context: settings,
    codeContext: service(asked),
    stages: build(stages(1), [], ["impact"]),
    repos: { "o/r": { disable_contexts: ["impact"] } },
  });
  try {
    await world.ready();
    expect(asked).toEqual([]);
    const reviewer = { contexts: ["impact" as const] };
    expect(world.config.contextsFor("o/r", reviewer)).toEqual([]);
    expect(world.config.contextsFor("o/s", reviewer)).toEqual(["impact"]);
    expect(await world.store.q.get("SELECT COUNT(*)::int AS n FROM step_contexts WHERE kind = 'impact'")).toEqual({
      n: 0,
    });
  } finally {
    await removeWorld(world);
  }
});
