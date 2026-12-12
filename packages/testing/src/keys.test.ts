/** A card's key is the Patrol's own: nothing takes anything from what it says. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

test("nothing reads a card's key", () => {
  const found = Bun.spawnSync(["git", "-C", ROOT, "ls-files", "packages/*/src/*.ts", "apps/*/src/*.ts", "scripts/*.ts"])
    .stdout.toString()
    .split("\n")
    .filter((path) => path && !path.endsWith(".test.ts") && existsSync(join(ROOT, path)))
    .filter((path) =>
      /(card_id|cardId)\??\.(split|slice|match|substring|indexOf)\(/.test(readFileSync(join(ROOT, path), "utf8")),
    );
  expect(found).toEqual([]);
});
