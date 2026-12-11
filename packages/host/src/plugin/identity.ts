/** Hiding who produced what: vendor, harness and model names are redacted from what a blind reviewer reads. */

import type { InputRef } from "@omnipatrol/kernel";

const VENDORS = [
  "Anthropic",
  "Claude",
  "OpenAI",
  "Codex",
  "GPT",
  "DeepSeek",
  "Moonshot",
  "Kimi",
  "OpenCode",
  "Ollama",
  "Google",
  "Gemini",
  "Antigravity",
  "Pi coding agent",
  "Grok",
  "xAI",
];
const REDACTED = "[omitted]";

export function identityNames(agents: Iterable<{ harness: string; model: string }>): string[] {
  const names = new Set<string>(VENDORS);
  for (const agent of agents) {
    names.add(agent.harness);
    names.add(agent.model);
    for (const part of agent.model.split(/[/:#@_.\-\s]+/)) {
      if (part.length >= 4 && !/^\d+$/.test(part)) names.add(part);
    }
  }
  return [...names].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

export function redactIdentity(text: string, names: Iterable<string>): string {
  let out = text;
  for (const name of names) {
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, "gi");
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

export function inputRef(kind: string, id: string, sha256: string): InputRef {
  return { kind, id, sha256 };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
