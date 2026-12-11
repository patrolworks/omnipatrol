import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCommand } from "@omnipatrol/kernel";
import { latestDeploy } from "../../host/src/store/deploys.ts";
import { removeWorld, tempWorld, type World, type WorldInit } from "./world.ts";

const DEPLOY = { "o/r": { deploy: ["deploy-r"] } };
const MERGE = "m".repeat(40);

async function inWorld(init: WorldInit, body: (world: World) => Promise<void>): Promise<void> {
  const world = await tempWorld(init);
  try {
    await body(world);
  } finally {
    await removeWorld(world);
  }
}

async function done(world: World): Promise<void> {
  await world.ready();
  world.merge();
  await world.until(async () => (await world.item())?.state === "done");
  await world.ticks();
}

const folder = (world: World, name: string) => join(world.config.runtime.state_dir, "deploy", name);
const files = (world: World, name: string) =>
  existsSync(folder(world, name)) ? readdirSync(folder(world, name)).filter((f) => f.endsWith(".json")) : [];
const requests = (world: World) =>
  files(world, "requests").map((f) => JSON.parse(readFileSync(join(folder(world, "requests"), f), "utf8")));
const said = (world: World, text: string) => world.comments().filter((body) => body.includes(text)).length;

test("the command is /deploy, or /deploy confirm", async () => {
  expect(parseCommand("/deploy")).toEqual({ kind: "deploy", arg: null });
  expect(parseCommand("/deploy confirm")).toEqual({ kind: "deploy", arg: "confirm" });
  expect(parseCommand("/deploy now")).toBeNull();
});

describe("/deploy on a card", () => {
  test("from an operator, on a card in Done, one request is left with the merged commit", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      await world.close();
      await world.open();
      await world.ticks(2);
      expect(requests(world)).toEqual([
        {
          id: expect.any(String),
          repo: "o/r",
          issue: 1,
          card: "P-1",
          sha: MERGE,
          confirm: false,
          by: "alice",
        },
      ]);
      expect(said(world, "Deploy requested")).toBe(1);
    }));

  test("confirm is passed on", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy confirm");
      await world.ticks();
      expect(requests(world)[0]?.confirm).toBe(true);
    }));

  test("a second one while the first waits adds nothing", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks();
      world.forge.say("o/r#1", "/deploy");
      await world.ticks();
      expect(requests(world)).toHaveLength(1);
      expect(said(world, "already waiting")).toBe(1);
    }));

  test("someone who may not, or an edited comment, asks nothing", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy", "mallory");
      world.forge.say("o/r#1", "/deploy", "alice", true);
      await world.ticks(2);
      expect(requests(world)).toEqual([]);
    }));

  test("before Done it is answered and not done", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await world.ready();
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      expect(requests(world)).toEqual([]);
      expect(said(world, "only a card in Done")).toBe(1);
    }));

  test("a repository with no deploy says so", async () =>
    inWorld({}, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks();
      expect(requests(world)).toEqual([]);
      expect(said(world, "No deploy is configured")).toBe(1);
    }));

  test("asked at the machine, it is the same request", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      await world.store.addRequest({ kind: "deploy", repo: "o/r", issue_number: 1 });
      await world.ticks();
      expect(requests(world)[0]).toMatchObject({ card: "P-1", sha: MERGE, confirm: false, by: "the machine" });
    }));

  test("the result is said once on the issue, and then forgotten", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      mkdirSync(folder(world, "results"), { recursive: true });
      const result = { id: "dep-1", card: "P-1", status: "confirm", message: "migrations changed" };
      writeFileSync(join(folder(world, "results"), "dep-1.json"), JSON.stringify(result));
      writeFileSync(join(folder(world, "results"), "broken.json"), "{");
      await world.ticks(3);
      expect(said(world, "migrations changed")).toBe(1);
      expect(said(world, "/deploy confirm")).toBe(1);
      expect(files(world, "results")).toEqual(["broken.json"]);
    }));
});

const answer = (world: World, status: string, message = "") => {
  const id = requests(world)[0].id as string;
  rmSync(join(folder(world, "requests"), `${id}.json`));
  mkdirSync(folder(world, "results"), { recursive: true });
  writeFileSync(join(folder(world, "results"), `${id}.json`), JSON.stringify({ id, card: "P-1", status, message }));
};

describe("deploy without a column", () => {
  const where = async (world: World) => [(await world.item())?.accepted_stage, world.issue().status];
  const row = (world: World) => latestDeploy(world.store, "P-1");

  test("the id of a request is one the deploy service accepts", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      // deploy/runner.ts of the patrol repository sets aside any other.
      expect(requests(world)[0].id).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    }));

  test("/deploy leaves a requested row, and the card stays in Done", async () =>
    await inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      expect(await row(world)).toMatchObject({ state: "requested", sha: MERGE, confirm: false, requested_by: "alice" });
      expect((await row(world))?.request_id).toBe(requests(world)[0].id);
      expect(await where(world)).toEqual(["Done", "Done"]);
    }));

  test("an ok result closes the row, is said once, and the same commit is not asked again", async () =>
    await inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      answer(world, "ok", "installed");
      await world.ticks(3);
      expect(await row(world)).toMatchObject({ state: "ok", message: "installed" });
      expect((await row(world))?.finished_at).not.toBeNull();
      expect(said(world, "Deployed.")).toBe(1);
      expect(await where(world)).toEqual(["Done", "Done"]);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      expect(requests(world)).toEqual([]);
      expect(said(world, `Already deployed: ${MERGE.slice(0, 7)}.`)).toBe(1);
    }));

  test("asked at the machine, the card stays in Done too", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      await world.store.addRequest({ kind: "deploy", repo: "o/r", issue_number: 1 });
      await world.ticks(2);
      expect(await row(world)).toMatchObject({ state: "requested", requested_by: "the machine" });
      expect(await where(world)).toEqual(["Done", "Done"]);
    }));

  test("a deploy that needs confirmation is reopened by /deploy confirm and can end ok", async () =>
    await inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      const first = (await row(world))?.request_id;
      answer(world, "confirm", "migrations changed");
      await world.ticks(3);
      expect(await row(world)).toMatchObject({ state: "needs_confirm", message: "migrations changed" });
      expect(said(world, "needs `/deploy confirm`")).toBe(1);
      world.forge.say("o/r#1", "/deploy confirm");
      await world.ticks(2);
      expect(await row(world)).toMatchObject({ state: "requested", confirm: true, finished_at: null });
      expect((await row(world))?.request_id).not.toBe(first);
      answer(world, "ok");
      await world.ticks(3);
      expect((await row(world))?.state).toBe("ok");
    }));

  test("a failed deploy keeps its message and can be asked again", async () =>
    await inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      answer(world, "failed", "disk full");
      await world.ticks(3);
      expect(await row(world)).toMatchObject({ state: "failed", message: "disk full" });
      expect(said(world, "The deploy failed.")).toBe(1);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      expect(requests(world)).toHaveLength(1);
      expect((await row(world))?.state).toBe("requested");
    }));

  test("a result with no row is said once and forgotten, whatever its status", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      mkdirSync(folder(world, "results"), { recursive: true });
      const result = { id: "dep-old", card: "P-1", status: "ok", message: "installed before the table" };
      writeFileSync(join(folder(world, "results"), "dep-old.json"), JSON.stringify(result));
      await world.ticks(3);
      expect(said(world, "installed before the table")).toBe(1);
      expect(files(world, "results")).toEqual([]);
      expect(await row(world)).toBeNull();
    }));

  test("a request that cannot be written ends the row failed, not requested for ever", async () =>
    await inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      mkdirSync(join(world.config.runtime.state_dir, "deploy"), { recursive: true });
      writeFileSync(folder(world, "requests"), "not a folder");
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(2);
      expect((await row(world))?.state).toBe("failed");
      expect((await row(world))?.message).toContain("Could not write the request");
      expect(said(world, "Deploy requested")).toBe(0);
      expect(said(world, "Could not write the request")).toBe(1);
    }));

  test("the same comment read again asks nothing more", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.forge.say("o/r#1", "/deploy");
      await world.ticks(5);
      expect(requests(world)).toHaveLength(1);
      expect(said(world, "Deploy requested")).toBe(1);
    }));

  test("an item put in a column called Deploy asks nothing and changes nothing", async () =>
    await inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.issue().status = "Deploy";
      await world.ticks(4);
      expect(requests(world)).toEqual([]);
      expect(await row(world)).toBeNull();
      expect((await world.item())?.accepted_stage).toBe("Done");
      expect(said(world, "Deploy requested")).toBe(0);
    }));

  test("a /deploy on the pull request asks nothing", async () =>
    inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      const pr = world.forge.prs.at(-1);
      if (!pr) throw new Error("no pull request");
      world.forge.add(pr.number, { on_board: false });
      world.forge.say(`o/r#${pr.number}`, "/deploy");
      await world.ticks(3);
      expect(requests(world)).toEqual([]);
      expect(await row(world)).toBeNull();
    }));

  test("a drag back to Done keeps the card in Done", async () =>
    await inWorld({ repos: DEPLOY }, async (world) => {
      await done(world);
      world.issue().status = "Plan";
      await world.ticks(3);
      world.issue().status = "Done";
      await world.ticks(3);
      expect((await world.item())?.accepted_stage).toBe("Done");
    }));
});
