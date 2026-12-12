import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "@omnipatrol/config";
import { cardView, EventReader, Reconciler, type TurnState } from "@omnipatrol/host";
import { stringify } from "yaml";
import { main } from "../../host/src/cli.ts";
import { GitHubClient } from "../../host/src/forge/github/client.ts";
import { openRepositories } from "../../host/src/forge/open.ts";
import { createNativeIssue, nativeIssue } from "../../host/src/store/native-issues.ts";
import { openStoreAt } from "./db.ts";
import { FAKE_HARNESSES, FakeRuntime } from "./fakes/runtime.ts";
import { removeWorld, stages, tempWorld, type World } from "./world.ts";

class BundleRuntime extends FakeRuntime {
  readonly checks = new Set<string>();

  constructor(
    private readonly directory: string,
    private readonly checkExit: number,
  ) {
    super();
  }

  override async checkoutBundle(name: string, sha: string, data: Uint8Array): Promise<string> {
    const dir = mkdtempSync(join(this.directory, "bundle-"));
    try {
      const bundle = join(dir, "source.bundle");
      writeFileSync(bundle, data);
      expect(execFileSync("git", ["bundle", "list-heads", bundle], { encoding: "utf8" }).trim()).toBe(
        `${sha} refs/heads/patrol-snapshot`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return this.checkout(name, "", sha);
  }

  override async startTurn(name: string, turnId: string, argv: readonly string[], deadline: number): Promise<void> {
    if (!name.startsWith("pcheck-")) return super.startTurn(name, turnId, argv, deadline);
    expect(argv).toEqual(["true"]);
    expect(this.boxes.get(name)?.providers).toEqual([]);
    this.checks.add(name);
  }

  override async turnState(name: string, turnId: string): Promise<TurnState> {
    if (!name.startsWith("pcheck-")) return super.turnState(name, turnId);
    return this.checks.has(name)
      ? { state: "exited", exit_code: this.checkExit, timed_out: false, started: 1, ended: 2 }
      : { state: "missing", exit_code: null, timed_out: false, started: null, ended: null };
  }
}

const worlds: World[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await removeWorld(world);
});

for (const checkExit of [0, 1]) {
  test(`native issue works with Git and sandbox checks (exit ${checkExit})`, async () => {
    const world = await tempWorld();
    worlds.push(world);
    const repo = join(world.tmp, "repo");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    mkdirSync(join(repo, "src"), { recursive: true });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "src/x"), "");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
    const initial = git("rev-parse", "main");
    writeFileSync(join(repo, ".git/hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const configPath = join(world.tmp, "omnipatrol.yaml");
    const stateDir = join(world.tmp, "state");
    writeFileSync(
      configPath,
      stringify({
        version: 1,
        openshell: { image: "img" },
        repos: { "lab/app": { backend: { kind: "local", path: repo, branch: "main", checks: { test: ["true"] } } } },
        workflows: { default: { default: true, stages: stages(), handoff: "manual", max_review_attempts: 1 } },
        runtime: { instance: "test", state_dir: stateDir },
      }),
    );
    const body = join(world.tmp, "issue.md");
    writeFileSync(body, "Add content to src/x.");
    // Beside writes are gated on the bridge heartbeat: this world runs a full-mode bridge.
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "bridge.alive"), `full ${new Date().toISOString()}\n`, { mode: 0o600 });
    const cli = async (...args: string[]) => {
      const prev = process.env.PATROL_OMNIPATROL_DATABASE_URL;
      process.env.PATROL_OMNIPATROL_DATABASE_URL = world.url;
      try {
        return await main([...args, "--config", configPath]);
      } finally {
        if (prev === undefined) delete process.env.PATROL_OMNIPATROL_DATABASE_URL;
        else process.env.PATROL_OMNIPATROL_DATABASE_URL = prev;
      }
    };
    expect(await cli("create", "lab/app", "--title", "Native issue", "--body-file", body)).toBe(0);
    expect(await cli("start", "P-1")).toBe(0);
    const config = loadConfig(configPath);
    const runtime = new BundleRuntime(world.tmp, checkExit);
    const open = () => {
      const store = openStoreAt(world.url);
      const outside = openRepositories(
        config,
        store,
        runtime,
        {},
        () => {
          throw new Error("attempt to read a key");
        },
        () => {},
      );
      const reader = new EventReader(
        store,
        runtime,
        (name) => {
          const harness = FAKE_HARNESSES[name];
          if (!harness) throw new Error(`unknown harness ${name}`);
          return harness;
        },
        false,
      );
      return {
        store,
        bridge: new Reconciler(config, store, outside, runtime, outside.publisher, reader, FAKE_HARNESSES),
      };
    };
    let { store, bridge } = open();
    try {
      expect((await store.getCard("P-1"))?.body).toBe("Add content to src/x.");
      for (let i = 0; i < 60; i += 1) {
        expect((await bridge.tick()).errors).toEqual([]);
        const state = (await store.getCard("P-1"))?.state;
        if (state === "awaiting_approval") expect(await cli("approve", "P-1")).toBe(0);
        else if (state === "ready" || state === "blocked") break;
      }
      expect(git("rev-parse", "main")).toBe(initial);
      expect(runtime.checks.size).toBe(1);
      expect((await store.getCard("P-1"))?.state).toBe(checkExit === 0 ? "ready" : "blocked");
      if (checkExit !== 0) {
        expect(git("branch", "--list", "patrol/issue-P-1")).toBe("");
        return;
      }
      expect(git("show", "patrol/issue-P-1:src/x")).toBe("x");
      expect((await cardView(store, "P-1"))?.pr?.branch).toBe("patrol/issue-P-1");
      await store.close();
      ({ store, bridge } = open());
      git("merge", "--ff-only", "patrol/issue-P-1");
      git("branch", "-d", "patrol/issue-P-1");
      expect((await bridge.tick()).errors).toEqual([]);
      expect((await store.getCard("P-1"))?.state).toBe("done");
    } finally {
      await store.close();
    }
  });
}

test("a lost issue creation response is retried after reopening without duplicating the card or the issue", async () => {
  const world = await tempWorld();
  worlds.push(world);
  const card = await createNativeIssue(world.store, "o/r", "Native issue", "Body", "https://github.com/o/r");
  let posts = 0;
  const url = "https://github.com/o/r/issues/7";
  const github = new GitHubClient(
    { token: async () => "test" },
    {
      botLogin: world.forge.botLogin(),
      fetchImpl: async (endpoint, init) => {
        const path = new URL(endpoint);
        expect(path.pathname).toBe("/repos/o/r/issues");
        if (init.method === "POST") {
          posts += 1;
          const body = JSON.parse(String(init.body)).body;
          world.forge.add(7, { body, status: "Spec" });
          return new Response(null, { status: 502 });
        }
        expect(path.searchParams.get("state")).toBe("all");
        const issue = world.forge.issues.get("o/r#7");
        return Response.json(issue ? [{ ...issue, user: { login: world.forge.botLogin() }, html_url: url }] : []);
      },
    },
  );
  Object.assign(world.forge, { ensureIssue: github.ensureIssue.bind(github) });
  expect((await world.ticks()).errors.join(" ")).toContain("502");
  expect((await nativeIssue(world.store, card.card_id))?.remote_number).toBeNull();
  await world.reopen();
  world.clock.t += 901;
  expect((await world.ticks()).errors).toEqual([]);
  expect(posts).toBe(1);
  expect((await world.store.cards()).map(({ card_id }) => card_id)).toEqual([card.card_id]);
  expect((await world.store.cardByIssue("o/r", 7))?.card_id).toBe(card.card_id);
  expect((await nativeIssue(world.store, card.card_id))?.remote_url).toBe(url);
});
