import { describe, expect, test } from "bun:test";
import { ForgeUnavailable } from "@omnipatrol/host";
import { removeWorld, tempWorld, type World, type WorldInit } from "./world.ts";

async function inWorld(init: WorldInit, body: (world: World) => Promise<void>): Promise<void> {
  const world = await tempWorld(init);
  try {
    await body(world);
  } finally {
    await removeWorld(world);
  }
}

const skipped = (world: World) => world.comments().filter((comment) => comment.includes("does not skip phases"));

describe("without a Project", () => {
  test("an authorized /start creates the card and takes it to a pull request", async () =>
    await inWorld({ mirror: false }, async (world) => {
      const issue = world.forge.add(1, { on_board: false });
      world.forge.say("o/r#1", "/start");
      await world.until(async () => (await world.item())?.state === "ready");
      await world.ticks();
      expect(world.forge.prs).toHaveLength(1);
      expect(await world.item()).toMatchObject({ card_id: "P-1", accepted_stage: "Build", mirror_item_id: null });
      expect(issue.labels).toEqual(["patrol:ready"]);
      expect(world.forge.calls.filter((call) => ["list_items", "set_status", "add_item"].includes(call))).toEqual([]);
      world.merge();
      await world.until(async () => (await world.item())?.state === "done");
      await world.ticks();
      expect(issue.state).toBe("CLOSED");
      expect(issue.labels).toEqual([]);
    }));

  test("an issue nobody asked for is ignored", async () =>
    inWorld({ mirror: false }, async (world) => {
      world.forge.add(1);
      world.forge.say("o/r#1", "looks good");
      await world.ticks(3);
      expect(await world.store.cards()).toEqual([]);
    }));
});

describe("the Project as a mirror", () => {
  test("a Project that fails in the middle of a round does not stop it, and catches up", async () =>
    await inWorld({}, async (world) => {
      const issue = await world.start();
      await world.ticks(2);
      for (let i = 0; i < 8; i += 1) world.forge.failNext("list_items", new ForgeUnavailable("project down", 0));
      await world.ticks();
      expect(world.last.errors.join()).toContain("mirror: project down");
      await world.until(async () => (await world.item())?.state === "ready");
      await world.ticks(10);
      expect(issue.status).toBe("Build");
      expect(skipped(world)).toEqual([]);
    }));

  test("a column that only lags behind is not taken for a request", async () =>
    await inWorld({}, async (world) => {
      const issue = await world.start();
      for (let i = 0; i < 40; i += 1) world.forge.failNext("set_status", new ForgeUnavailable("down", 0));
      await world.until(async () => (await world.item())?.accepted_stage === "Plan");
      await world.ticks(3);
      expect(issue.status).toBe("Spec");
      expect((await world.item())?.state).not.toBe("cancelled");
      expect(skipped(world)).toEqual([]);
    }));

  test("changes made while the Project was down do not come back as requests", async () =>
    await inWorld({}, async (world) => {
      const issue = await world.start();
      // One move fails and waits to be tried again; the next one comes before that.
      world.forge.failNext("set_status", new ForgeUnavailable("down", world.clock.t + 900));
      await world.until(async () => (await world.item())?.state === "ready");
      await world.ticks(40);
      expect(skipped(world)).toEqual([]);
      expect(issue.status).toBe("Build");
      expect(await world.item()).toMatchObject({ accepted_stage: "Build", state: "ready" });
    }));

  test("an issue already on the Project, started while it was down, is not cancelled", async () =>
    await inWorld({}, async (world) => {
      const issue = world.forge.add(1, { on_board: false });
      await world.ticks();
      issue.on_board = true;
      for (let i = 0; i < 3; i += 1) world.forge.failNext("list_items", new ForgeUnavailable("down", 0));
      for (let i = 0; i < 3; i += 1) world.forge.failNext("add_item", new ForgeUnavailable("down", 0));
      world.forge.say("o/r#1", "/start");
      await world.ticks(30);
      expect((await world.item())?.state).not.toBe("cancelled");
      expect((await world.item())?.accepted_stage).not.toBe("Backlog");
      expect(issue.status).toBe((await world.item())?.accepted_stage as string);
      expect(skipped(world)).toEqual([]);
    }));

  test("a return to Backlog survives an answer from the Project that was lost", async () =>
    inWorld({}, async (world) => {
      const issue = world.forge.add(1);
      await world.ticks();
      world.forge.say("o/r#1", "/start");
      // The column is moved, and the Patrol never hears that it was.
      world.forge.failNext("set_status", new ForgeUnavailable("lost", world.clock.t + 90), true);
      await world.ticks();
      expect(issue.status).toBe("Spec");
      // In the same second: the clock says nothing about which came first.
      issue.status = "Backlog";
      await world.ticks(8);
      expect(issue.status).toBe("Backlog");
      expect(await world.item()).toMatchObject({ state: "cancelled", accepted_stage: "Backlog" });
    }));

  test("a move that landed unheard does not stop the ones after it", async () =>
    await inWorld({}, async (world) => {
      const issue = await world.start();
      world.forge.failNext("set_status", new ForgeUnavailable("lost", world.clock.t + 900), true);
      await world.until(async () => (await world.item())?.state === "ready");
      await world.ticks(40);
      expect(issue.status).toBe("Build");
      expect(skipped(world)).toEqual([]);
    }));

  test("cards already open are mirrored when the Project is turned on", async () =>
    await inWorld({ mirror: false }, async (world) => {
      const issue = world.forge.add(1, { on_board: false });
      world.forge.say("o/r#1", "/start");
      await world.until(async () => (await world.item())?.accepted_stage === "Plan");
      world.mirrored = true;
      await world.reopen();
      await world.ticks(2);
      expect(issue.on_board).toBe(true);
      expect(issue.status).toBe((await world.item())?.accepted_stage as string);
      expect((await world.item())?.mirror_item_id).toBe("item-o/r#1");
      expect(skipped(world)).toEqual([]);
    }));
});

describe("the loop", () => {
  test("a card whose pull request cannot be read waits for the next tick", async () =>
    await inWorld({}, async (world) => {
      await world.ready();
      const id = world.forge.say("o/r#1", "/stop");
      world.forge.failNext("get_pr", new ForgeUnavailable("down", 0));
      await world.ticks();
      expect(await world.store.seenEvent("comment", String(id))).toBe(false);
      await world.ticks();
      expect((await world.item())?.state).toBe("blocked");
    }));
});

describe("a delivery that cannot be read", () => {
  test("neither the mirror nor a request decides anything about the card", async () =>
    await inWorld({}, async (world) => {
      await world.ready();
      world.merge();
      world.issue().status = "Backlog";
      const id = await world.store.addRequest({ kind: "stop", repo: "o/r", issue_number: 1 });
      world.forge.failNext("get_pr", new ForgeUnavailable("down", 0));
      await world.ticks();
      expect((await world.item())?.state).toBe("ready");
      expect((await world.store.pendingRequests()).map((request) => request.id)).toEqual([id]);
      await world.ticks();
      expect((await world.item())?.state).toBe("done");
    }));
});
