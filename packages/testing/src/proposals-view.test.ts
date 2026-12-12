import { expect, test } from "bun:test";
import { date } from "../../host/src/store/db.ts";
import { createNativeIssue } from "../../host/src/store/native-issues.ts";
import { proposalsOf } from "../../host/src/view/proposals.ts";
import { removeWorld, tempWorld } from "./world.ts";

test("proposals include all pending and only the 20 most recent decisions", async () => {
  const world = await tempWorld();
  try {
    const add = async (state: string, stage: string, updated: number, origin = "proposal") => {
      const card = await createNativeIssue(world.store, "o/r", `title ${updated}`, `body ${updated}`, null);
      await world.store.q.run(
        "UPDATE cards SET origin = ?, state = ?, accepted_stage = ?, updated_at = ? WHERE id = ?",
        origin,
        state,
        stage,
        date(updated),
        card.card_id,
      );
      return card.card_id;
    };
    const pending = await add("idle", "Backlog", 1);
    await add("idle", "Backlog", 2, "issue");
    for (let n = 3; n < 24; n++) await add("running", "Spec", n);
    const discarded = await add("discarded", "Backlog", 24);
    await world.store.q.run("UPDATE cards SET reason = ? WHERE id = ?", "covered", discarded);
    const list = await proposalsOf(world.store);
    expect(list).toHaveLength(21);
    expect(list[0]).toMatchObject({ card: pending, decision: "pending", body: "body 1" });
    expect(list[1]).toMatchObject({ card: discarded, decision: "discarded", decidedReason: "covered" });
    expect(list[2]?.decision).toBe("started");
  } finally {
    await removeWorld(world);
  }
});
