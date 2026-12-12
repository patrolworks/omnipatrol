import { parse as parseYaml } from "yaml";

/** Splits a markdown file with a leading `---` YAML block. Null when there is no such block. */
export function frontmatter(text: string): { data: Record<string, unknown>; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return null;
  const data = parseYaml(match[1] ?? "");
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  return { data: data as Record<string, unknown>, body: text.slice(match[0].length) };
}
