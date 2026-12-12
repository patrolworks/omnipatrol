import { expect, test } from "bun:test";
import { C, removeWorld, tempWorld, type World } from "../../../testing/src/world.ts";
import { CodexGithub } from "./codex-github.ts";
import type { Delivery } from "./port.ts";

const BOT = "chatgpt-codex-connector[bot]";

async function lab(): Promise<{ world: World; provider: CodexGithub; delivery: Delivery; key: string }> {
  const world = await tempWorld({ repos: { "o/r": { review: ["codex-github"] } } });
  await world.ready();
  const pr = world.forge.prs[0];
  if (!pr) throw new Error("no pull request");
  world.forge.add(pr.number, { on_board: false });
  world.clock.t += 60;
  const item = await world.item();
  const delivery = {
    card_id: C,
    repo: pr.repo,
    base_sha: item?.base_sha ?? "",
    head_sha: item?.candidate_sha ?? "",
    pr_number: pr.number,
  };
  return { world, provider: new CodexGithub(world.config), delivery, key: `${pr.repo}#${pr.number}` };
}

test("request comments @codex review once per head sha", async () => {
  const { world, provider, delivery, key } = await lab();
  try {
    const first = await provider.request(world.rec, delivery);
    const second = await provider.request(world.rec, delivery);
    expect(second).toBe(first);
    expect(world.forge.botComments(key).filter((text) => text.includes("@codex review"))).toHaveLength(1);
    expect(provider.problem("o/r")).toBeNull();
    await expect(provider.request(world.rec, { ...delivery, pr_number: null })).rejects.toThrow(
      "codex-github needs a pull request",
    );
  } finally {
    await removeWorld(world);
  }
});

test("collect is null until the bot reviews this head", async () => {
  const { world, provider, delivery } = await lab();
  try {
    const ref = await provider.request(world.rec, delivery);
    expect(await provider.collect(world.rec, delivery, ref)).toBeNull();
    world.forge.submitReview(delivery.repo, delivery.pr_number as number, "alice", delivery.head_sha, "not the bot");
    expect(await provider.collect(world.rec, delivery, ref)).toBeNull();
  } finally {
    await removeWorld(world);
  }
});

test("P1 inline comment becomes a blocking finding with path:line", async () => {
  const { world, provider, delivery } = await lab();
  try {
    const ref = await provider.request(world.rec, delivery);
    world.clock.t += 30;
    const number = delivery.pr_number as number;
    world.forge.review(
      delivery.repo,
      number,
      "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Guard the null**\n\nIt can crash.",
      "src/a.ts",
      9,
      BOT,
      delivery.head_sha,
    );
    world.forge.review(delivery.repo, number, "P2: Rename.", "src/b.ts", null, BOT, delivery.head_sha);
    world.forge.review(delivery.repo, number, "Style nit.", "src/c.ts", 1, BOT, delivery.head_sha);
    world.forge.submitReview(delivery.repo, number, BOT, delivery.head_sha, "Codex review");
    const found = await provider.collect(world.rec, delivery, ref);
    expect(found?.map((item) => [item.severity, item.location, item.category])).toEqual([
      ["blocking", "src/a.ts:9", "codex"],
      ["major", "src/b.ts", "codex"],
      ["minor", "src/c.ts:1", "codex"],
    ]);
    expect(found?.[0]?.summary.startsWith("Guard the null")).toBe(true);
    expect(found?.[0]?.summary).not.toContain("Badge");
  } finally {
    await removeWorld(world);
  }
});

test("a review of an older sha is ignored", async () => {
  const { world, provider, delivery } = await lab();
  try {
    const ref = await provider.request(world.rec, delivery);
    world.clock.t += 30;
    const number = delivery.pr_number as number;
    world.forge.review(delivery.repo, number, "P1: old.", "src/a.ts", 1, BOT, "e".repeat(40));
    world.forge.submitReview(delivery.repo, number, BOT, "e".repeat(40), "old review");
    expect(await provider.collect(world.rec, delivery, ref)).toBeNull();
  } finally {
    await removeWorld(world);
  }
});

test("a review with no inline comments is an empty finding list", async () => {
  const { world, provider, delivery } = await lab();
  try {
    const ref = await provider.request(world.rec, delivery);
    world.clock.t += 30;
    world.forge.submitReview(delivery.repo, delivery.pr_number as number, BOT, delivery.head_sha, "Looks good.");
    expect(await provider.collect(world.rec, delivery, ref)).toEqual([]);
  } finally {
    await removeWorld(world);
  }
});
