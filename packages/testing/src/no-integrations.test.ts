/**
 * The integrations are optional: a Patrol with only this backend installed has no `tracepatrol` and no `contextpatrol`
 * section, and a card still goes from Spec to Done. What the other modules add is extra, never a requirement.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { removeWorld, tempWorld } from "./world.ts";

const ROOT = join(import.meta.dir, "../../..");

describe("a Patrol with no integration installed", () => {
  test("loads a configuration with neither section", async () => {
    const world = await tempWorld({});
    try {
      expect(world.config.tracepatrol).toBeNull();
      expect(world.config.contextpatrol).toBeNull();
      expect(world.memory).toBeNull();
    } finally {
      await removeWorld(world);
    }
  });

  test("runs a card from Spec to Done", async () => {
    const world = await tempWorld({ candidates: 1 });
    try {
      await world.start();
      await world.until(async () => (await world.item())?.state === "ready");
      world.merge();
      await world.until(async () => (await world.item())?.state === "done");
      expect((await world.item())?.accepted_stage).toBe("Done");
      const stages = (await world.store.executions("P-1")).map((row) => row.stage);
      expect(stages).toContain("spec");
      expect(stages).toContain("build");
    } finally {
      await removeWorld(world);
    }
  });

  test("the example configuration offers both sections as optional and commented out", () => {
    const example = parse(readFileSync(join(ROOT, "omnipatrol.example.yaml"), "utf8")) as Record<string, unknown>;
    expect(example.tracepatrol).toBeUndefined();
    expect(example.contextpatrol).toBeUndefined();
  });
});
