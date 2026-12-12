import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeConflict } from "@omnipatrol/host";
import { fetchCommits } from "../../host/src/git/fetch-commits.ts";
import { runCommand } from "../../host/src/reconcile/operator.ts";
import { OpenCodeReview } from "../../host/src/review/open-code-review.ts";
import type { Delivery, PullFinding, PullReviewer } from "../../host/src/review/port.ts";
import { collectPullReviews, currentFindings, requestPullReviews } from "../../host/src/review/pull-reviews.ts";
import { pullReviewsOf } from "../../host/src/store/pull-reviews.ts";
import { C, K, removeWorld, tempWorld, type World } from "./world.ts";

const OCR = { command: "ocr", language: "English" };

/** A provider that records what it is asked and answers what the test says. */
export class FakeReviewer implements PullReviewer {
  readonly requests: Delivery[] = [];
  answer: PullFinding[] | null = null;
  failure: Error | null = null;
  constructor(readonly name: "open-code-review" | "codex-github") {}
  problem(): string | null {
    return null;
  }
  async request(_bridge: unknown, delivery: Delivery): Promise<string> {
    this.requests.push(delivery);
    return `ref-${this.requests.length}`;
  }
  async collect(): Promise<PullFinding[] | null> {
    if (this.failure) throw this.failure;
    return this.answer;
  }
}

function withReviewers(world: World, ...names: ("open-code-review" | "codex-github")[]) {
  const fakes = names.map((name) => new FakeReviewer(name));
  for (const fake of fakes) world.rec.reviewers[fake.name] = fake;
  return fakes;
}

async function inWorld(
  providers: string[],
  body: (world: World) => Promise<void>,
  extra: { open_code_review?: Record<string, unknown> } = {},
): Promise<void> {
  const world = await tempWorld({
    open_code_review: OCR,
    repos: { "o/r": { review: providers } },
    ...extra,
  });
  try {
    await world.ready();
    await body(world);
  } finally {
    await removeWorld(world);
  }
}

const card = async (world: World) => {
  const item = await world.item();
  if (!item) throw new Error("missing card");
  return item;
};
const cli = { source: "cli" as const, ref: "t" };
const review = { kind: "review", arg: null } as const;

describe("/review", () => {
  test("/review records one requested row per configured provider and sha", async () =>
    await inWorld(["open-code-review", "codex-github"], async (world) => {
      const [ocr, codex] = withReviewers(world, "open-code-review", "codex-github");
      const current = await card(world);
      expect(await runCommand(world.rec, current, review, cli)).toBe("review-requested");
      const rows = await pullReviewsOf(world.store, C);
      expect(rows.map((row) => [row.provider, row.state, row.head_sha])).toEqual([
        ["codex-github", "requested", current.candidate_sha ?? ""],
        ["open-code-review", "requested", current.candidate_sha ?? ""],
      ]);
      expect(rows.map((row) => row.request_ref).sort()).toEqual(["ref-1", "ref-1"]);
      expect(ocr?.requests[0]).toMatchObject({ card_id: C, repo: "o/r", head_sha: current.candidate_sha });
      expect(codex?.requests.length).toBe(1);
    }));

  test("asking twice for the same sha does nothing", async () =>
    await inWorld(["open-code-review"], async (world) => {
      const [ocr] = withReviewers(world, "open-code-review");
      const current = await card(world);
      await runCommand(world.rec, current, review, cli);
      expect(await runCommand(world.rec, current, review, cli)).toBe("ignored");
      expect(ocr?.requests.length).toBe(1);
      expect((await pullReviewsOf(world.store, C)).length).toBe(1);
    }));

  test("/review never reopens the card", async () =>
    await inWorld(["open-code-review"], async (world) => {
      withReviewers(world, "open-code-review");
      const before = await card(world);
      const executions = (await world.store.executions(C)).length;
      await runCommand(world.rec, before, review, cli);
      await world.ticks(2);
      const after = await card(world);
      expect([after.state, after.accepted_stage, after.cursor, after.generation]).toEqual([
        before.state,
        before.accepted_stage,
        before.cursor,
        before.generation,
      ]);
      expect((await world.store.executions(C)).length).toBe(executions);
    }));

  test("/review on the card issue points to the pull request", async () =>
    inWorld(["open-code-review"], async (world) => {
      const [ocr] = withReviewers(world, "open-code-review");
      world.forge.say(K, "/review");
      await world.ticks(2);
      expect(world.comments().some((text) => text.includes("Use /review on the pull request."))).toBe(true);
      expect(ocr?.requests).toEqual([]);
      expect(await pullReviewsOf(world.store, C)).toEqual([]);
    }));

  test("/review on the pull request asks the providers of its card", async () =>
    inWorld(["open-code-review"], async (world) => {
      const [ocr] = withReviewers(world, "open-code-review");
      const pr = world.forge.prs.at(-1);
      if (!pr) throw new Error("no pull request");
      world.forge.add(pr.number, { on_board: false });
      world.forge.say(`o/r#${pr.number}`, "/review");
      await world.ticks(2);
      expect(ocr?.requests.length).toBe(1);
    }));

  test("a repository with review: [] answers ignored", async () =>
    await inWorld([], async (world) => {
      withReviewers(world, "open-code-review");
      expect(await runCommand(world.rec, await card(world), review, cli)).toBe("ignored");
      expect(await pullReviewsOf(world.store, C)).toEqual([]);
    }));

  test("a request older than 30 minutes fails with its reason", async () =>
    await inWorld(["open-code-review"], async (world) => {
      withReviewers(world, "open-code-review");
      await requestPullReviews(world.rec, await card(world));
      world.clock.t += 31 * 60;
      await collectPullReviews(world.rec);
      const [row] = await pullReviewsOf(world.store, C);
      expect(row?.state).toBe("failed");
      expect(row?.reason).toBe("timeout after 30 min");
      expect(row?.finished_at).not.toBeNull();
    }));

  test("a finished review keeps its findings, and only the current commit counts", async () =>
    await inWorld(["open-code-review"], async (world) => {
      const [ocr] = withReviewers(world, "open-code-review");
      const found: PullFinding = { severity: "major", category: "open-code-review", location: "a.ts:3", summary: "x" };
      const current = await card(world);
      await requestPullReviews(world.rec, current);
      if (ocr) ocr.answer = [found];
      await collectPullReviews(world.rec);
      expect((await pullReviewsOf(world.store, C))[0]?.state).toBe("done");
      expect(await currentFindings(world.rec, current)).toEqual([{ ...found, provider: "open-code-review" }]);
      expect(await currentFindings(world.rec, { ...current, candidate_sha: "e".repeat(40) })).toEqual([]);
    }));

  test("a failing provider is recorded as failed with a reason and can be asked again", async () =>
    await inWorld(["open-code-review"], async (world) => {
      const [ocr] = withReviewers(world, "open-code-review");
      const current = await card(world);
      await requestPullReviews(world.rec, current);
      if (ocr) ocr.failure = new Error("model said no sk-ABCDEFGHIJKLMNOPQRSTUV");
      await collectPullReviews(world.rec);
      const [row] = await pullReviewsOf(world.store, C);
      expect(row?.state).toBe("failed");
      expect(row?.reason).not.toContain("ABCDEFGHIJKLMNOPQRSTUV");
      if (ocr) ocr.failure = null;
      expect(await requestPullReviews(world.rec, current)).toBe("review-requested");
      expect((await pullReviewsOf(world.store, C))[0]?.state).toBe("requested");
    }));
});

/** A repository with two commits, and a script standing in for `ocr`. */
function laboratory() {
  const dir = mkdtempSync(join(tmpdir(), "patrol-ocr-lab-"));
  const tree = join(dir, "work");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", tree, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
      encoding: "utf8",
    }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", tree]);
  writeFileSync(join(tree, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "one");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(tree, "a.txt"), "one\ntwo\nthree\n");
  git("commit", "-qam", "two");
  const head = git("rev-parse", "HEAD");
  const command = join(dir, "ocr");
  const report = JSON.stringify({
    comments: [
      { path: "a.txt", start_line: 2, end_line: 3, content: "Two lines without a test." },
      { path: "", content: "A general remark." },
    ],
  });
  writeFileSync(command, `#!/bin/sh\nif [ "$1" = review ]; then printf '%s\\n' '${report}'; fi\n`);
  chmodSync(command, 0o700);
  return { dir, tree, base, head, command };
}

const ENV = {
  PATROL_OCR_LLM_URL: "https://llm.example.test/v1",
  PATROL_OCR_LLM_TOKEN: "llm-secret-value",
  PATROL_OCR_LLM_MODEL: "demo-model",
};

async function settle(provider: OpenCodeReview, world: World, delivery: Delivery) {
  const ref = await provider.request(world.rec, delivery);
  await provider.settled();
  return provider.collect(world.rec, delivery, ref);
}

describe("open-code-review", () => {
  test("open-code-review fetches through the repository backend, not github.com", async () => {
    const lab = laboratory();
    const world = await tempWorld({
      mirror: false,
      open_code_review: { command: lab.command },
      repos: { "o/r": { review: ["open-code-review"] } },
    });
    try {
      world.forge.fetchHook = (_repo, shas, dir) => fetchCommits({ url: lab.tree, username: "", token: "", shas, dir });
      world.forge.add(7, { on_board: false });
      const provider = new OpenCodeReview({ config: world.config.openCodeReview as never, env: ENV });
      const delivery = { card_id: C, repo: "o/r", base_sha: lab.base, head_sha: lab.head, pr_number: null };
      const found = await settle(provider, world, delivery);
      expect(world.forge.fetched.map(({ repo, shas }) => [repo, shas])).toEqual([["o/r", [lab.base, lab.head]]]);
      expect(found?.map((finding) => finding.location)).toEqual(["a.txt:3", null]);
      expect(found?.[0]).toMatchObject({ severity: "major", category: "open-code-review" });
    } finally {
      await removeWorld(world);
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  test("open-code-review posts inline comments on a Forgejo pull request", async () => {
    const lab = laboratory();
    const backend = {
      kind: "forgejo",
      url: "https://forge.example.test",
      username: "patrol",
      token_env: "PATROL_OMNIPATROL_FORGEJO_TOKEN",
      operators: ["alice"],
      required_checks: ["test"],
    };
    const world = await tempWorld({
      mirror: false,
      open_code_review: { command: lab.command },
      repos: { "o/r": { backend, review: ["open-code-review"] } },
    });
    try {
      world.forge.fetchHook = (_repo, shas, dir) => fetchCommits({ url: lab.tree, username: "", token: "", shas, dir });
      world.forge.add(7, { on_board: false });
      const provider = new OpenCodeReview({ config: world.config.openCodeReview as never, env: ENV });
      const delivery = { card_id: C, repo: "o/r", base_sha: lab.base, head_sha: lab.head, pr_number: 7 };
      await settle(provider, world, delivery);
      expect(world.forge.postedReviews.map(({ number, headSha }) => [number, headSha])).toEqual([[7, lab.head]]);
      expect(world.forge.postedReviews[0]?.comments[0]).toMatchObject({ path: "a.txt", line: 3, start_line: 2 });
      expect(world.forge.botComments("o/r#7").some((text) => text.startsWith("<!-- ocr-summary -->"))).toBe(true);
    } finally {
      await removeWorld(world);
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  test("open-code-review on a local repository stores findings without posting", async () => {
    const lab = laboratory();
    const backend = { kind: "local", path: lab.tree, branch: "main", checks: { test: ["true"] } };
    const world = await tempWorld({
      mirror: false,
      open_code_review: { command: lab.command },
      repos: { "o/r": { backend, review: ["open-code-review"] } },
    });
    try {
      world.forge.fetchHook = (_repo, shas, dir) => fetchCommits({ url: lab.tree, username: "", token: "", shas, dir });
      world.forge.add(7, { on_board: false });
      const provider = new OpenCodeReview({ config: world.config.openCodeReview as never, env: ENV });
      const found = await settle(provider, world, {
        card_id: C,
        repo: "o/r",
        base_sha: lab.base,
        head_sha: lab.head,
        pr_number: -1,
      });
      expect(found?.length).toBe(2);
      expect(world.forge.postedReviews).toEqual([]);
      expect([...world.forge.issues.values()].flatMap((issue) => issue.comments)).toEqual([]);
    } finally {
      await removeWorld(world);
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  test("a line the forge rejects stays in the summary", async () => {
    const lab = laboratory();
    const world = await tempWorld({
      mirror: false,
      open_code_review: { command: lab.command },
      repos: { "o/r": { review: ["open-code-review"] } },
    });
    try {
      world.forge.fetchHook = (_repo, shas, dir) => fetchCommits({ url: lab.tree, username: "", token: "", shas, dir });
      world.forge.failNext("post_review", new ForgeConflict("line is not in the diff"));
      world.forge.failNext("post_review", new ForgeConflict("line is not in the diff"));
      world.forge.add(7, { on_board: false });
      const provider = new OpenCodeReview({ config: world.config.openCodeReview as never, env: ENV });
      await settle(provider, world, { card_id: C, repo: "o/r", base_sha: lab.base, head_sha: lab.head, pr_number: 7 });
      expect(world.forge.postedReviews).toEqual([]);
      const summary = world.forge.botComments("o/r#7").find((text) => text.startsWith("<!-- ocr-summary -->"));
      expect(summary).toContain("GitHub could not post this as an inline comment");
      expect(summary).toContain("Two lines without a test.");
    } finally {
      await removeWorld(world);
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  test("a failure is commented once and the model output is not repeated", async () => {
    const lab = laboratory();
    writeFileSync(lab.command, '#!/bin/sh\nprintf "%s\\n" "$OCR_LLM_TOKEN" >&2\nexit 1\n');
    const world = await tempWorld({
      mirror: false,
      open_code_review: { command: lab.command },
      repos: { "o/r": { review: ["open-code-review"] } },
    });
    try {
      world.forge.fetchHook = (_repo, shas, dir) => fetchCommits({ url: lab.tree, username: "", token: "", shas, dir });
      world.forge.add(7, { on_board: false });
      const provider = new OpenCodeReview({ config: world.config.openCodeReview as never, env: ENV });
      const delivery = { card_id: C, repo: "o/r", base_sha: lab.base, head_sha: lab.head, pr_number: 7 };
      const ref = await provider.request(world.rec, delivery);
      await provider.settled();
      await expect(provider.collect(world.rec, delivery, ref)).rejects.toThrow("[redacted]");
      const notes = world.forge.botComments("o/r#7").filter((text) => text.startsWith("<!-- ocr-error -->"));
      expect(notes.length).toBe(1);
      expect(notes[0]).not.toContain("llm-secret-value");
    } finally {
      await removeWorld(world);
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  test("a request with the model or the command missing is told what, without values", async () => {
    const provider = new OpenCodeReview({
      config: {
        command: "ocr-missing-xyz",
        url_env: "PATROL_OCR_LLM_URL",
        token_env: "PATROL_OCR_LLM_TOKEN",
        model_env: "PATROL_OCR_LLM_MODEL",
        use_anthropic: false,
        language: "English",
      },
      env: { PATROL_OCR_LLM_TOKEN: "s3cret-value-123" },
    });
    const problem = provider.problem();
    expect(problem).toContain("missing PATROL_OCR_LLM_URL, PATROL_OCR_LLM_MODEL");
    expect(problem).toContain("command not found: ocr-missing-xyz");
    expect(problem).not.toContain("s3cret-value-123");
  });
});
