import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_FILES, schemaText } from "./schemas.ts";

const dir = join(import.meta.dir, "../../../schemas");

for (const name of Object.keys(SCHEMA_FILES) as (keyof typeof SCHEMA_FILES)[]) {
  test(`schemas/${name} matches the zod contract (run \`bun run schemas\`)`, () => {
    expect(readFileSync(join(dir, name), "utf8")).toBe(schemaText(name));
  });
}
