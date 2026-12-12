import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask } from "../../host/src/cli-board.ts";
import { createNativeIssue } from "../../host/src/store/native-issues.ts";
import { K, removeWorld, tempWorld, type World } from "./world.ts";

type Way = "comment" | "cli" | "console";

/** Ask for `/revise <text>` the way a comment, the CLI or the console would. */
async function revise(world: World, way: Way, text: string): Promise<void> {
  if (way === "comment") world.forge.say(K, `/revise ${text}`);
  else await world.store.addRequest({ kind: "revise", repo: "o/r", issue_number: 1, source: way }, text);
}

const outcomes = async (world: World) => (await world.store.recentRequests(20)).map((request) => request.outcome);

async function inWorld(body: (world: World) => Promise<void>, mirror = true): Promise<void> {
  const world = await tempWorld({ mirror, handoff: "manual" });
  try {
    await body(world);
  } finally {
    await removeWorld(world);
  }
}

describe("one runCommand for comments, the CLI and the console", () => {
  test("the same command from comment, cli and console has the same effect", async () => {
    const seen: unknown[] = [];
    for (const way of ["comment", "cli", "console"] as const) {
      await inWorld(async (world) => {
        await world.start();
        await world.until(async () => (await world.item())?.state === "awaiting_approval");
        await revise(world, way, "narrow the scope");
        await world.ticks(2);
        const item = await world.item();
        seen.push({ stage: item?.accepted_stage, generation: item?.generation, feedback: item?.feedback });
      });
    }
    expect(seen[0]).toEqual({ stage: "Spec", generation: 2, feedback: ["Operator feedback: narrow the scope"] });
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  test("a second identical revise request is ignored, one generation only", async () =>
    await inWorld(async (world) => {
      await world.start();
      await world.until(async () => (await world.item())?.state === "awaiting_approval");
      await revise(world, "cli", "same words");
      await revise(world, "cli", "same words");
      await world.ticks(2);
      expect((await world.item())?.generation).toBe(2);
      expect(await outcomes(world)).toContain("ignored: duplicate");
      expect((await outcomes(world)).filter((outcome) => outcome === "revised")).toHaveLength(1);
    }));

  test("a console request written while the bridge is down applies once after restart", async () =>
    await inWorld(async (world) => {
      await world.start();
      await world.until(async () => (await world.item())?.state === "awaiting_approval");
      await revise(world, "console", "while you were away");
      await world.reopen();
      await world.ticks(3);
      expect((await world.item())?.generation).toBe(2);
      expect((await world.store.recentRequests(5)).filter((request) => request.source === "console")).toHaveLength(1);
      expect((await outcomes(world)).filter((outcome) => outcome === "revised")).toHaveLength(1);
    }));

  test("a card of a local repository is fully operable without comments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "operator-local-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "x"), "");
    git("add", ".");
    git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "initial");
    const backend = { kind: "local", path: dir, branch: "main", checks: { test: ["true"] } };
    const world = await tempWorld({ mirror: false, handoff: "manual", repos: { "lab/app": { backend } } });
    try {
      const card = await createNativeIssue(world.store, "lab/app", "Local card", "Do the thing", null);
      const tell = (kind: Parameters<typeof ask>[1], argument: string | null = null) =>
        ask(world.store, kind, card.card_id, argument);
      await tell("start");
      await world.until(async () => (await world.store.getCard(card.card_id))?.state === "awaiting_approval");
      await tell("approve");
      await world.ticks(2);
      await tell("revise", "tighten it");
      await world.ticks(2);
      await tell("restart", "plan");
      await world.ticks(2);
      await tell("stop");
      await world.ticks(2);
      expect((await world.store.getCard(card.card_id))?.state).toBe("blocked");
      expect((await outcomes(world)).reverse()).toEqual(["started", "approved", "revised", "restarted", "stopped"]);
      expect(world.forge.issues.size).toBe(0);
    } finally {
      await removeWorld(world);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
