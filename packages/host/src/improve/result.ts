/** What the scout returns: at most one proposal, and the fingerprint that keeps it from repeating another. */

import { z } from "zod";

export const CATEGORIES = ["tests", "ci", "reliability", "performance", "security", "maintainability", "docs"] as const;

const Proposal = z.strictObject({
  title: z.string().min(8).max(120),
  category: z.enum(CATEGORIES),
  target: z.string().min(1).max(200),
  problem: z.string().min(1).max(4000),
  change: z.string().min(1).max(4000),
  acceptance: z.array(z.string().min(1).max(500)).min(1).max(8),
  size: z.enum(["S", "M", "L"]),
  risk: z.string().max(1000),
  evidence: z
    .array(
      z.strictObject({
        kind: z.enum(["file", "memory", "metric"]),
        ref: z.string().min(1),
        note: z.string().max(500),
      }),
    )
    .min(1)
    .max(10),
  skills_used: z.array(z.string()).default([]),
});

export const ImproveResult = z.strictObject({ proposal: Proposal.nullable() });

export type Proposal = z.infer<typeof Proposal>;
export type ImproveResult = z.infer<typeof ImproveResult>;

/**
 * Minuscules, no leading "./", `\` as `/`, spaces collapsed, no trailing `/`: the same problem is the same fingerprint
 * however it was typed.
 */
export function fingerprint(category: string, target: string): string {
  const normalized = target
    .toLowerCase()
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\s+/g, " ")
    .replace(/\/+$/, "");
  return `${category.toLowerCase()}:${normalized}`;
}
