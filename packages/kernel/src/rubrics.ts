/** Versioned rubrics: what reviewers score, and what the bridge checks itself. */

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { type Phase, sha256Hex } from "./contracts.ts";

export const GATE_IDS = [
  "contract_valid",
  "required_sections",
  "requirement_ids",
  "max_size",
  "requirements_covered",
  "tasks_have_tests",
  "patch_applies",
  "required_checks_pass",
  "no_tests_deleted",
] as const;
export type GateId = (typeof GATE_IDS)[number];

const ANCHORS: Record<number, string> = {
  0: "absent or wrong",
  1: "attempted with serious flaws",
  2: "acceptable, with a major flaw that needs fixing",
  3: "good, with at least one minor finding you name",
  4: "no finding at all, with concrete evidence (file:line, test or quote)",
};

export class RubricError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RubricError";
  }
}

const categorySchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z_]{1,30}$/),
  weight: z.int().min(1).max(10),
  floor: z.int().min(0).max(4),
  question: z.string().min(10),
});

const rubricSchema = z.strictObject({
  schema: z.literal("patrol.rubric.v1"),
  stage: z.enum(["Spec", "Plan", "Build"]),
  categories: z.array(categorySchema),
  gates: z.array(z.enum(GATE_IDS)),
  threshold: z.number().min(0).max(100),
  tie_margin: z.number().min(0).max(20).default(0),
  required_sections: z.array(z.string()).default([]),
  max_bytes: z.int().nullable().default(null),
});

export type Category = z.infer<typeof categorySchema>;
export type Rubric = z.infer<typeof rubricSchema> & { stage: Phase };

export function rubricPrompt(rubric: Rubric): string {
  const anchors = Object.entries(ANCHORS)
    .map(([score, meaning]) => `- ${score}: ${meaning}`)
    .join("\n");
  const categories = rubric.categories
    .map((category) => `- \`${category.id}\` (weight ${category.weight}): ${category.question}`)
    .join("\n");
  return `Score each category with an integer from 0 to 4:\n${anchors}\n\nCategories:\n${categories}\n`;
}

export function withTieMargin(rubric: Rubric, tieMargin: number): Rubric {
  return { ...rubric, tie_margin: tieMargin };
}

export function loadRubric(path: string): [Rubric, string] {
  try {
    const raw = new Uint8Array(readFileSync(path));
    const parsed = rubricSchema.safeParse(parseYaml(new TextDecoder().decode(raw)));
    if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join("; "));
    const ids = parsed.data.categories.map((category) => category.id);
    if (ids.length < 2 || new Set(ids).size !== ids.length) throw new Error("at least two categories, with unique ids");
    return [parsed.data, sha256Hex(raw)];
  } catch (exc) {
    if (exc instanceof RubricError) throw exc;
    const detail = exc instanceof Error ? exc.message : String(exc);
    throw new RubricError(`${path}: ${detail}`);
  }
}
