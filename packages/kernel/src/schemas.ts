/** JSON Schemas of the public sandbox contract, generated from the zod source of truth. */

import { z } from "zod";
import { producerResultSchema, scoreResultSchema, taskEnvelopeSchema } from "./contracts.ts";

export const SCHEMA_FILES = {
  "task.schema.json": taskEnvelopeSchema,
  "result.schema.json": z.union([producerResultSchema, scoreResultSchema]),
} as const;

/** The committed text of each schema file: stable key order, two-space indent, trailing newline. */
export function schemaText(name: keyof typeof SCHEMA_FILES): string {
  const schema = z.toJSONSchema(SCHEMA_FILES[name], { target: "draft-2020-12", io: "input" });
  const title = name === "task.schema.json" ? "TaskEnvelope" : "StageResult";
  return `${JSON.stringify({ title, ...schema }, null, 2)}\n`;
}
