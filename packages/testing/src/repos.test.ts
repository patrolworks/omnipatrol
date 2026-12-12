import { expect, test } from "bun:test";
import { removeWorld, tempWorld } from "./world.ts";

test("a card's sandboxes use the image and policy of its repository", async () => {
  const world = await tempWorld({ repos: { "o/r": { image: "img-r" } } });
  try {
    await world.start();
    await world.ticks(2);
    expect(world.rt.created[0]).toMatchObject({ image: "img-r", policy: world.config.sandbox("o/r").policy });
  } finally {
    await removeWorld(world);
  }
});
