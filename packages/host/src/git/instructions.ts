import { git } from "./publisher.ts";

export const MAX_INSTRUCTIONS_BYTES = 16 * 1024;
/** `AGENTS.md` first. The others stand in only for a repository that has not adopted the standard. */
const FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;

/**
 * The repository's own instructions for contributors, read from the commit and never from a working tree. Null when
 * the commit has none of the files. Past 16 KiB the text is cut and says how much was left out.
 */
export function repoInstructions(gitDir: string, sha: string): Uint8Array | null {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("invalid commit for repository instructions");
  for (const name of FILES) {
    let data: Uint8Array;
    try {
      git(gitDir, ["cat-file", "-e", `${sha}:${name}`]);
      data = git(gitDir, ["show", `${sha}:${name}`]);
    } catch {
      continue;
    }
    return limit(data);
  }
  return null;
}

function limit(data: Uint8Array): Uint8Array {
  if (data.byteLength <= MAX_INSTRUCTIONS_BYTES) return data;
  // A cut inside a character leaves a replacement mark at the end; drop it.
  const kept = new TextDecoder().decode(data.slice(0, MAX_INSTRUCTIONS_BYTES)).replace(/�+$/, "");
  const omitted = data.byteLength - new TextEncoder().encode(kept).byteLength;
  return new TextEncoder().encode(`${kept}\n[truncated: ${omitted} bytes omitted]\n`);
}
