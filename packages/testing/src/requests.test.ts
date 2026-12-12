import { describe, expect, test } from "bun:test";
import { ForgeUnavailable } from "@omnipatrol/host";
import { C, removeWorld, tempWorld, type World } from "./world.ts";

async function inWorld(body: (world: World) => Promise<void>): Promise<void> {
  const world = await tempWorld({ mirror: false });
  try {
    await body(world);
  } finally {
    await removeWorld(world);
  }
}

const ask = (world: World, kind: "add" | "start" | "stop", repo = "o/r", issue_number = 1) =>
  world.store.addRequest({ kind, repo, issue_number });
const outcomes = async (world: World) => (await world.store.recentRequests(20)).map((request) => request.outcome);

describe("requests from the machine", () => {
  test("add keeps the card in Backlog, start takes it to Spec, stop blocks it", async () =>
    await inWorld(async (world) => {
      world.forge.add(1);
      await ask(world, "add");
      await world.ticks();
      expect(await world.item()).toMatchObject({ card_id: C, accepted_stage: "Backlog", state: "idle" });
      await ask(world, "start");
      await world.ticks();
      expect((await world.item())?.accepted_stage).toBe("Spec");
      await ask(world, "stop");
      await world.ticks();
      expect((await world.item())?.state).toBe("blocked");
      expect(await outcomes(world)).toEqual(["stopped", "started", `added as ${C}`]);
      expect(await world.store.pendingRequests()).toEqual([]);
    }));

  test("the same request again changes nothing", async () =>
    await inWorld(async (world) => {
      world.forge.add(1);
      await ask(world, "start");
      await ask(world, "start");
      await world.ticks();
      expect(await world.store.cards()).toHaveLength(1);
      expect((await world.item())?.generation).toBe(1);
      expect((await outcomes(world))[0]).toBe("ignored: duplicate");
    }));

  test("one made while the bridge was stopped is applied when it returns", async () =>
    await inWorld(async (world) => {
      world.forge.add(1);
      await ask(world, "start");
      await world.reopen();
      await world.ticks();
      expect((await world.item())?.accepted_stage).toBe("Spec");
    }));

  test("what cannot be done is refused, with the reason", async () =>
    await inWorld(async (world) => {
      world.forge.add(2, { state: "CLOSED" });
      await ask(world, "start", "x/y", 1);
      await ask(world, "start", "o/r", 9);
      await ask(world, "start", "o/r", 2);
      await ask(world, "stop", "o/r", 9);
      await world.ticks();
      expect((await outcomes(world)).reverse()).toEqual([
        "refused: x/y is not a repository the Patrol serves",
        "refused: there is no issue o/r#9",
        "refused: the issue o/r#2 is closed",
        "refused: o/r#9 has no card",
      ]);
      expect(await world.store.cards()).toEqual([]);
    }));

  test("GitHub being down leaves the request waiting", async () =>
    await inWorld(async (world) => {
      world.forge.add(1);
      await ask(world, "start");
      world.forge.failNext("get_issue", new ForgeUnavailable("down", 0));
      await world.ticks();
      expect(await world.store.pendingRequests()).toHaveLength(1);
      await world.ticks();
      expect((await world.item())?.accepted_stage).toBe("Spec");
    }));
});
