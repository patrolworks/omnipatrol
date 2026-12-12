/** One real turn per harness through OpenShellRuntime (PATROL_LIVE=1). Spends a few tokens on each account. */

import { expect, test } from "bun:test";
import { join } from "node:path";
import { HARNESSES } from "../harness/index.ts";
import { OpenShellRuntime } from "../openshell/runtime.ts";
import { eventsPath } from "../reconcile/events.ts";
import { IN_DIR } from "../runtime/types.ts";
import { LIVE, LIVE_IMAGE, LIVE_REPO, LIVE_SHA, ROOT, waitFor } from "./support.ts";

const MODELS: Record<string, [string, string | null]> = {
  claude: ["claude-opus-5-5", "high"],
  codex: ["gpt-6.2-sol", "high"],
  opencode: ["opencode-go/deepseek-v4.1-flash", null],
  grok: ["grok-4.7", "low"],
  pi: ["kimi-k3.1-pro", null],
};

for (const name of Object.keys(MODELS).sort()) {
  test.skipIf(!LIVE)(
    `a real ${name} turn reads the checkout and reports usage`,
    async () => {
      const harness = HARNESSES[name];
      const [model, effort] = MODELS[name] ?? ["", null];
      if (!harness) throw new Error(`${name} harness missing`);
      const rt = new OpenShellRuntime(LIVE_IMAGE, join(ROOT, "deployment/host-image/policy.yaml"));
      const sandbox = `plive-${name}`;
      await rt.create({
        name: sandbox,
        providers: [...harness.providers, "patrol-github"],
        labels: { "patrol.dispatch": "live" },
      });
      try {
        await waitFor(
          () => rt.status(sandbox),
          (phase) => phase === "ready",
          60,
          3_000,
        );
        await rt.checkout(sandbox, LIVE_REPO, LIVE_SHA);
        for (const [path, data] of Object.entries(harness.files(model))) await rt.putFile(sandbox, path, data);
        await rt.putFile(
          sandbox,
          `${IN_DIR}/task.md`,
          new TextEncoder().encode('Run `git rev-parse HEAD`, then reply with only this JSON: {"head": "<the sha>"}\n'),
        );
        await rt.startTurn(sandbox, "t1", harness.argv(model, effort), 600);
        const state = await waitFor(
          () => rt.turnState(sandbox, "t1"),
          (s) => s.state === "exited",
          200,
          3_000,
        );
        const events = new TextDecoder()
          .decode(await rt.getFile(sandbox, eventsPath("t1"), 50_000_000))
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const final = (harness.finalText(events) ?? "").trim();
        const usage = harness.usage(events, model);
        expect(state.exit_code, final).toBe(0);
        expect(JSON.parse(final.replace(/^```json/, "").replace(/```$/, ""))).toEqual({ head: LIVE_SHA });
        expect(usage.model?.split("/").at(-1)).toBe(model.split("/").at(-1));
        expect(usage.input_tokens + usage.output_tokens).toBeGreaterThan(0);
      } finally {
        await rt.delete(sandbox);
      }
    },
    900_000,
  );
}
