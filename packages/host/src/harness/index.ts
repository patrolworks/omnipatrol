import { Agy } from "./agy/index.ts";
import { Claude } from "./claude/index.ts";
import { Codex } from "./codex/index.ts";
import { DisabledHarness } from "./disabled.ts";
import { Grok } from "./grok/index.ts";
import { OpenCode } from "./opencode/index.ts";
import { Pi } from "./pi/index.ts";
import type { Harness } from "./types.ts";

export const HARNESSES: Record<string, Harness> = {
  agy: new Agy(),
  claude: new Claude(),
  codex: new Codex(),
  grok: new Grok(),
  opencode: new OpenCode(),
  pi: new Pi(),
};

export function openHarness(name: string | null): Harness {
  if (name == null || name === "disabled") return new DisabledHarness();
  const found = HARNESSES[name];
  if (!found) throw new Error(`unknown harness ${name}`);
  return found;
}

export { QUOTA_MAX_WAIT_SECONDS, QUOTA_MIN_WAIT_SECONDS, quotaFromText } from "./quota.ts";
export { type Event, emptyUsage, type Harness, PROMPT, type Quota, type Usage } from "./types.ts";
export { DisabledHarness };
