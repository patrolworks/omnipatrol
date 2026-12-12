import { describe, expect, test } from "bun:test";
import { ForgeUnavailable } from "@omnipatrol/host";
import { removeWorld, tempWorld, type World } from "./world.ts";

async function inWorld(body: (world: World) => Promise<void>): Promise<void> {
  const world = await tempWorld({ mirror: false });
  try {
    await body(world);
  } finally {
    await removeWorld(world);
  }
}

describe("a /start found in the comments", () => {
  test("one written long before the Patrol first looked is left alone", async () =>
    inWorld(async (world) => {
      world.forge.add(1);
      world.forge.say("o/r#1", "/start");
      world.clock.t += 3600;
      world.forge.say("o/r#1", "any news?");
      await world.ticks(2);
      expect(await world.store.cards()).toEqual([]);
    }));

  test("a failure on the way does not lose it", async () =>
    await inWorld(async (world) => {
      world.forge.add(1);
      await world.ticks();
      world.forge.say("o/r#1", "/start");
      for (let i = 0; i < 10; i += 1) world.forge.failNext("list_comments", new ForgeUnavailable("down", 0));
      await world.ticks(10);
      expect(await world.store.cards()).toEqual([]);
      await world.ticks();
      expect((await world.item())?.accepted_stage).toBe("Spec");
    }));

  test("a repository the Patrol does not serve is never asked about", async () =>
    inWorld(async (world) => {
      world.forge.add(1, { repo: "x/y" });
      await world.ticks();
      world.forge.say("x/y#1", "/start");
      await world.ticks(2);
      expect(await world.store.cards()).toEqual([]);
    }));

  test("someone without permission creates no card, and is not asked about again", async () =>
    inWorld(async (world) => {
      world.forge.add(1);
      await world.ticks();
      const id = world.forge.say("o/r#1", "/start", "mallory");
      await world.ticks(2);
      expect(await world.store.cards()).toEqual([]);
      expect(await world.store.seenEvent("comment", String(id))).toBe(true);
    }));

  test("a comment on something that is not an issue does not hold the others back", async () =>
    inWorld(async (world) => {
      world.forge.add(2);
      await world.ticks();
      // A pull request has comments too, and `get` answers nothing for it.
      world.forge.add(1);
      world.forge.say("o/r#1", "/start");
      world.forge.get = (
        (real) => async (repo: string, number: number) =>
          number === 1 ? null : real(repo, number)
      )(world.forge.get.bind(world.forge));
      world.forge.say("o/r#2", "/start");
      await world.ticks(2);
      expect((await world.store.cards()).map((card) => card.issue_number)).toEqual([2]);
      expect(world.last.errors).toEqual([]);
    }));
});

describe("the history of an issue", () => {
  test("a command written before its card existed is not obeyed", async () =>
    inWorld(async (world) => {
      world.forge.add(1);
      world.forge.say("o/r#1", "/start");
      world.clock.t += 3600;
      await world.store.addRequest({ kind: "add", repo: "o/r", issue_number: 1 });
      await world.ticks(3);
      expect(await world.item()).toMatchObject({ accepted_stage: "Backlog", state: "idle" });
    }));

  test("what followed a /start while the bridge was away still counts", async () =>
    await inWorld(async (world) => {
      world.forge.add(1);
      await world.ticks();
      world.forge.say("o/r#1", "/start");
      world.clock.t += 60;
      world.forge.say("o/r#1", "/stop");
      world.clock.t += 3600;
      await world.ticks(2);
      expect((await world.item())?.state).toBe("blocked");
    }));
});
