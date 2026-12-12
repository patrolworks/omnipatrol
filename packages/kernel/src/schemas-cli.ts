/** `bun run schemas`: rewrite schemas/*.json from the zod contracts. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_FILES, schemaText } from "./schemas.ts";

const dir = join(import.meta.dir, "../../../schemas");
for (const name of Object.keys(SCHEMA_FILES) as (keyof typeof SCHEMA_FILES)[]) {
  writeFileSync(join(dir, name), schemaText(name));
  console.log(`wrote schemas/${name}`);
}
