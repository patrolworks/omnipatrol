import { ConfigError } from "@omnipatrol/config";
import { z } from "zod";
import { frontmatter } from "./frontmatter.ts";

export const NAME = /^[a-z][a-z0-9-]{1,63}$/;
export const SKILL_NAME = /^[a-z0-9-]{1,64}$/;
export const MAX_AGENTS_MD = 16 * 1024;
export const MAX_SKILL_LINES = 500;
export const MAX_BUNDLE_SKILLS = 24;
export const MAX_BUNDLE_BYTES = 256 * 1024;

/** `plugin.json`. Strict on purpose: an unknown key is an error, so it never becomes a place for vendor settings. */
export const manifestSchema = z.strictObject({
  name: z.string().regex(NAME),
  version: z.string().min(1),
  description: z.string().min(1),
  agents: z.record(
    z.string().regex(NAME),
    z.strictObject({
      description: z.string().min(1).max(1024),
      skills: z.array(z.string().min(1)).min(1),
    }),
  ),
});
export type Manifest = z.infer<typeof manifestSchema>;

export function checkAgentsMd(id: string, text: string): string {
  if (/^---\r?\n/.test(text)) throw new ConfigError(`agent ${id}: AGENTS.md must not have frontmatter`);
  if (new TextEncoder().encode(text).length > MAX_AGENTS_MD)
    throw new ConfigError(`agent ${id}: AGENTS.md is over 16 KiB`);
  if (!/^## Result contract\s*$/m.test(text)) throw new ConfigError(`agent ${id}: no Result contract section`);
  return text.trim();
}

/** The Agent Skills rules: name equals the directory, a description that says when to use it, a bounded body. */
export function checkSkill(id: string, directory: string, text: string): { name: string; description: string } {
  const parsed = frontmatter(text);
  const name = parsed?.data.name;
  const description = parsed?.data.description;
  if (typeof name !== "string" || name !== directory || !SKILL_NAME.test(name))
    throw new ConfigError(`skill ${id}: name must equal the directory (${directory}) in [a-z0-9-], 1 to 64 characters`);
  if (typeof description !== "string" || description.length === 0 || description.length > 1024)
    throw new ConfigError(`skill ${id}: description must have 1 to 1024 characters`);
  if (!/use when/i.test(description)) throw new ConfigError(`skill ${id}: description must say when to use the skill`);
  if (text.split("\n").length > MAX_SKILL_LINES) throw new ConfigError(`skill ${id}: over ${MAX_SKILL_LINES} lines`);
  return { name, description };
}
