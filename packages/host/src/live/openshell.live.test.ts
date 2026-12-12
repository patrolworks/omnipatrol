/** OpenShellRuntime against the real gateway. PATROL_LIVE=1; one short Claude turn in the sandbox repository. */

import { expect, test } from "bun:test";
import { join } from "node:path";
import { HARNESSES } from "../harness/index.ts";
import { OpenShellRuntime } from "../openshell/runtime.ts";
import { eventsPath, parseLines } from "../reconcile/events.ts";
import { IN_DIR, OUT_DIR } from "../runtime/types.ts";
import { LIVE, LIVE_IMAGE, LIVE_REPO, LIVE_SHA, ROOT, waitFor } from "./support.ts";

test.skipIf(!LIVE)(
  "a full turn round trip: create, checkout, files, detached turn, live follow, stop, delete",
  async () => {
    const rt = new OpenShellRuntime(LIVE_IMAGE, join(ROOT, "deployment/host-image/policy.yaml"));
    const name = "plive-runtime1";
    const spec = { name, providers: ["patrol-claude", "patrol-github"], labels: { "patrol.dispatch": "live" } };
    await rt.create(spec);
    await rt.create(spec); // idempotent
    try {
      expect(
        await waitFor(
          () => rt.status(name),
          (phase) => phase === "ready",
          60,
          3_000,
        ),
      ).toBe("ready");
      const listed = (await rt.sandboxes()).map(([n, labels]) => [n, labels["patrol.dispatch"]]);
      expect(listed).toContainEqual([name, "live"]);
      expect(await rt.checkout(name, LIVE_REPO, LIVE_SHA)).toBe(LIVE_SHA);
      expect(await rt.checkout(name, LIVE_REPO, LIVE_SHA)).toBe(LIVE_SHA);

      const blob = new Uint8Array(256 * 4096).map((_, i) => i % 256);
      await rt.putFile(name, `${IN_DIR}/blob.bin`, blob);
      await rt.putFile(
        name,
        `${IN_DIR}/task.md`,
        new TextEncoder().encode('Reply with only this JSON: {"ok": true}\n'),
      );
      const claude = HARNESSES.claude;
      if (!claude) throw new Error("claude harness missing");
      await rt.startTurn(name, "t1", claude.argv("claude-opus-5-5", null), 300);
      await rt.startTurn(name, "t1", claude.argv("claude-opus-5-5", null), 300); // second start is a no-op

      const chunks: Uint8Array[] = [];
      const controller = new AbortController();
      const reader = (async () => {
        for await (const chunk of rt.follow(name, eventsPath("t1"), 0)) {
          chunks.push(chunk);
          if (controller.signal.aborted) break;
        }
      })();
      const state = await waitFor(
        () => rt.turnState(name, "t1"),
        (s) => s.state === "exited",
        100,
        3_000,
      );
      await Bun.sleep(3_000);
      controller.abort();
      await Promise.race([reader, Bun.sleep(5_000)]);

      expect(state.exit_code).toBe(0);
      expect(state.timed_out).toBe(false);
      expect(state.started).not.toBeNull();
      const data = await rt.getFile(name, eventsPath("t1"), 10_000_000);
      expect(Buffer.concat(chunks).equals(Buffer.from(data))).toBe(true);
      const { rows } = parseLines(data, 0, claude);
      const events = new TextDecoder()
        .decode(data)
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(JSON.parse(claude.finalText(events) ?? "{}")).toEqual({ ok: true });
      expect(rows.at(-1)?.[1]).toBe("final");
      expect(Buffer.from(await rt.getFile(name, `${IN_DIR}/blob.bin`, blob.length)).equals(Buffer.from(blob))).toBe(
        true,
      );
      expect(await rt.fileDigest(name, `${OUT_DIR}/nothing`)).toBeNull();
      expect(await rt.stopTurn(name, "t1")).toBe(true);
      expect((await rt.turnState(name, "missing-turn")).state).toBe("missing");
    } finally {
      await rt.delete(name);
    }
    expect(await rt.status(name)).toBe("missing");
  },
  600_000,
);
