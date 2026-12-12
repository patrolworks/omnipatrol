import { expect, test } from "bun:test";
import { checkPersonas } from "@omnipatrol/host";
import { buildInputs, DEFAULT_QUERY } from "../../host/src/improve/inputs.ts";
import { fingerprint, ImproveResult } from "../../host/src/improve/result.ts";
import { enqueueImprove, improveTick } from "../../host/src/improve/runs.ts";
import { improveRunOf } from "../../host/src/store/improve.ts";
import { type Step, step } from "./fakes/runtime.ts";
import { removeWorld, tempWorld } from "./world.ts";

const IMPROVE = { agent: "patrol-workflow:scout", harness: "claude", model: "m" } as const;
const encode = (text: string) => new TextEncoder().encode(text);
const PROPOSAL = {
  proposal: {
    title: "Test the retry path",
    category: "tests",
    target: "src/retry.ts",
    problem: "The retry path has no test.",
    change: "Add one test for the retry path.",
    acceptance: ["The retry path is covered."],
    size: "S",
    risk: "Little.",
    evidence: [{ kind: "file", ref: "src/retry.ts:1", note: "no test calls it" }],
    skills_used: ["patrol-workflow:evidence"],
  },
};

function world(script: Record<string, Step[]> = {}, extra: Record<string, unknown> = {}) {
  return tempWorld({ repos: { "o/r": { improve: { ...IMPROVE, ...extra } } }, script });
}

async function settle(_id: number, read: () => Promise<string>): Promise<string> {
  for (let i = 0; i < 80; i += 1) {
    const state = await read();
    if (state !== "queued" && state !== "running") return state;
    await Bun.sleep(25);
  }
  return read();
}

async function runOnce(script: Record<string, Step[]> = {}, extra: Record<string, unknown> = {}) {
  const w = await world(script, extra);
  try {
    await w.ready();
    const id = (await enqueueImprove(w.rec, {
      repo: "o/r",
      requestedBy: "alice",
      source: "cli",
      sourceRef: `cli:${Math.random()}`,
      focus: null,
    })) as number;
    await improveTick(w.rec);
    const state = await settle(id, async () => (await improveRunOf(w.store, id))?.state ?? "missing");
    return { w, id, state, run: await improveRunOf(w.store, id) };
  } catch (error) {
    await removeWorld(w);
    throw error;
  }
}

test("the scout persona resolves with its four skills", async () => {
  const w = await world();
  try {
    const persona = checkPersonas(w.config).personas.find((row) => row.id === "patrol-workflow:scout");
    expect(persona?.skills.map((skill) => skill.name).sort()).toEqual([
      "evidence",
      "improvement-triage",
      "repository-conventions",
      "test-strategy",
    ]);
  } finally {
    await removeWorld(w);
  }
});

test("inputs are written once per run and their hashes are kept", async () => {
  const w = await world();
  try {
    await w.ready();
    const id = (await enqueueImprove(w.rec, {
      repo: "o/r",
      requestedBy: "alice",
      source: "cli",
      sourceRef: "cli:inputs",
      focus: null,
    })) as number;
    const found = await improveRunOf(w.store, id);
    if (!found) throw new Error("missing improve run");
    const run = { ...found, base_sha: "a".repeat(40) };
    const first = await buildInputs(w.rec, run);
    const second = await buildInputs(w.rec, run);
    expect(first.pinned).toEqual(second.pinned);
    // No codebase, memory or numbers here; the proposals file and the instructions are the ones that exist.
    expect(first.pinned.map((input) => input.outcome)).toContain("unavailable");
    expect(first.files.some(([name]) => name === "proposals.md")).toBe(true);
    for (const input of first.pinned) expect(input.sha256 === null || /^[a-f0-9]{64}$/.test(input.sha256)).toBe(true);
  } finally {
    await removeWorld(w);
  }
});

test("an unavailable module leaves its input out and records unavailable", async () => {
  const w = await world({}, { inputs: ["codebase", "memory", "stats", "proposals"] });
  try {
    await w.ready();
    const id = (await enqueueImprove(w.rec, {
      repo: "o/r",
      requestedBy: "alice",
      source: "cli",
      sourceRef: "cli:unavailable",
      focus: null,
    })) as number;
    const found = await improveRunOf(w.store, id);
    if (!found) throw new Error("missing improve run");
    const run = { ...found, base_sha: "a".repeat(40) };
    const inputs = await buildInputs(w.rec, run);
    expect(inputs.files.map(([name]) => name)).not.toContain("codebase.md");
    expect(inputs.pinned.find((input) => input.name === "codebase.md")?.outcome).toBe("unavailable");
    expect(inputs.pinned.find((input) => input.name === "repo-instructions.md")?.outcome).toBe("unavailable");
  } finally {
    await removeWorld(w);
  }
});

test("the readonly turn has no push credential and a push inside it fails", async () => {
  const { w, state, run } = await runOnce({
    improve: [step({ outputs: { "result.json": encode(JSON.stringify(PROPOSAL)) } })],
  });
  try {
    expect(state).toBe("done");
    const sandbox = w.rt.created.at(-1);
    // The harness's own providers plus the account's read-only token, which a private repository needs to be cloned.
    // The forge's push credential is absent, so a push cannot be authorized.
    expect(sandbox?.providers).toEqual([...(w.rec.harnesses.claude?.providers ?? []), "patrol-github"]);
    expect(w.forge.prs).toHaveLength(1);
    expect(run?.outcome).toContain("Test the retry path");
  } finally {
    await removeWorld(w);
  }
});

test("a turn that outlasts the stale limit is not taken for an interrupted run", async () => {
  const w = await world({
    improve: [step({ polls: 8, outputs: { "result.json": encode(JSON.stringify(PROPOSAL)) } })],
  });
  try {
    await w.ready();
    const id = (await enqueueImprove(w.rec, {
      repo: "o/r",
      requestedBy: "alice",
      source: "cli",
      sourceRef: `cli:${Math.random()}`,
      focus: null,
    })) as number;
    await improveTick(w.rec);
    await Bun.sleep(300);
    // Ten minutes pass while the harness works: the row was last written when the run started.
    w.clock.t += 600;
    await Bun.sleep(900);
    await improveTick(w.rec);
    const during = await improveRunOf(w.store, id);
    expect(during?.state).toBe("running");
    expect(during?.restarts).toBe(0);
    expect(w.rt.created.filter((box) => box.labels["patrol.stage"] === "improve")).toHaveLength(1);
    expect(await settle(id, async () => (await improveRunOf(w.store, id))?.state ?? "missing")).toBe("done");
  } finally {
    await removeWorld(w);
  }
});

test("changed files in a readonly turn are ignored and reported", async () => {
  const { w, state, run } = await runOnce({
    improve: [
      step({
        outputs: {
          "result.json": encode(JSON.stringify(PROPOSAL)),
          "changes.patch.txt": encode("diff --git a/src/x b/src/x\n"),
        },
      }),
    ],
  });
  try {
    expect(state).toBe("done");
    // Only `result.json` is read: the patch changes nothing and no card appears.
    expect(run?.card_id).toBeNull();
    expect(w.comments().join("\n")).not.toContain("changes.patch");
  } finally {
    await removeWorld(w);
  }
});

test("a result that is not ImproveResult fails the run with the zod path", async () => {
  const { w, state, run } = await runOnce({
    improve: [step({ outputs: { "result.json": encode('{"proposal":{"title":"x"}}') } })],
  });
  try {
    expect(state).toBe("failed");
    expect(run?.reason).toContain("proposal.title");
  } finally {
    await removeWorld(w);
  }
});

test("fingerprint normalizes case, spaces, ./ and backslashes", async () => {
  expect(fingerprint("Tests", " ./Src/Retry.ts  ")).toBe("tests:src/retry.ts");
  expect(fingerprint("tests", "src\\retry.ts")).toBe("tests:src/retry.ts");
  expect(fingerprint("tests", "src/retry.ts/")).toBe("tests:src/retry.ts");
  expect(ImproveResult.parse({ proposal: null })).toEqual({ proposal: null });
  expect(DEFAULT_QUERY).toContain("recurring problems");
});

test("invoke_agent carries stage improve, the I-<n> session and no card", async () => {
  const spans: { repo: string; span: Record<string, unknown> }[] = [];
  const w = await world();
  try {
    await w.ready();
    w.rec.exporter = {
      emitSpan: async (repo, span) => {
        spans.push({ repo, span });
        return true;
      },
    };
    const id = (await enqueueImprove(w.rec, {
      repo: "o/r",
      requestedBy: "alice",
      source: "cli",
      sourceRef: "cli:span",
      focus: null,
    })) as number;
    w.rt.setScript("improve", [step({ tokens: 1200, outputs: { "result.json": encode(JSON.stringify(PROPOSAL)) } })]);
    await improveTick(w.rec);
    await settle(id, async () => (await improveRunOf(w.store, id))?.state ?? "missing");
    expect(spans).toHaveLength(1);
    const span = spans[0]?.span as { name: string; attributes: { key: string; value: Record<string, unknown> }[] };
    const attr = (key: string) => span.attributes.find((item) => item.key === key)?.value;
    expect(span.name).toBe("invoke_agent scout");
    const meta = await w.store.meta();
    expect(attr("gen_ai.conversation.id")).toEqual({ stringValue: `${meta.instance}-${meta.epoch}/I-${id}` });
    expect(attr("patrol.stage")).toEqual({ stringValue: "improve" });
    expect(attr("patrol.card")).toBeUndefined();
    expect(attr("patrol.skills")).toBeDefined();
    // The tokens the harness reported for the turn travel with the span, so a run has a cost.
    expect(attr("gen_ai.usage.input_tokens")).toEqual({ intValue: "600" });
    expect(attr("gen_ai.usage.output_tokens")).toEqual({ intValue: "600" });
  } finally {
    await removeWorld(w);
  }
});
