import { describe, expect, test } from "bun:test";
import { removeWorld, tempWorld, type World, type WorldInit } from "./world.ts";

async function inWorld(init: WorldInit, body: (world: World) => Promise<void>): Promise<void> {
  const world = await tempWorld(init);
  try {
    await body(world);
  } finally {
    await removeWorld(world);
  }
}

const providers = (world: World) => world.rt.created.flatMap((box) => box.providers).filter((p) => /github/.test(p));

describe("an owner with a GitHub App of its own", () => {
  test("without apps, every repository uses the one account", async () =>
    inWorld({}, async (world) => {
      expect(world.config.account("o/r")).toEqual({ owner: null, suffix: "", sandbox_provider: "patrol-github" });
      await world.ready();
      expect(new Set(providers(world))).toEqual(new Set(["patrol-github"]));
    }));

  test("its repositories get its secrets and its sandbox provider, whatever the case of the name", async () =>
    inWorld({ apps: { O: { suffix: "OTHER" } } }, async (world) => {
      expect(world.config.account("o/r")).toEqual({
        owner: "o",
        suffix: "_OTHER",
        sandbox_provider: "patrol-github-other",
      });
      expect(world.config.account("someone/r").suffix).toBe("");
      await world.ready();
      expect(new Set(providers(world))).toEqual(new Set(["patrol-github-other"]));
    }));

  test("a suffix the secrets file cannot hold is refused", async () => {
    await expect(tempWorld({ apps: { o: { suffix: "other-1" } } })).rejects.toThrow();
  });
});
