import { expect, test } from "bun:test";
import { askDeploy, finishDeploy, latestDeploy } from "../../host/src/store/deploys.ts";
import { migrationFiles } from "../../host/src/store/migrate.ts";
import { newCard, type Store } from "../../host/src/store/store.ts";
import { withTestStore } from "./db.ts";

async function seedDeployStore(use: (db: Store) => Promise<void>): Promise<void> {
  await withTestStore(async ({ store }) => {
    await store.upsertCard(
      newCard({ card_id: "P-1", repo: "o/r", issue_number: 1, title: "t", cursor: { stage: "spec", attempt: 1 } }),
    );
    await use(store);
  });
}

const ask = (requestId: string, over: { sha?: string; confirm?: boolean } = {}) => ({
  cardId: "P-1",
  sha: over.sha ?? "a".repeat(40),
  requestId,
  confirm: over.confirm ?? false,
  by: "operator",
});

test("a second ask while the first waits is told to wait", async () => {
  await seedDeployStore(async (db) => {
    expect(await askDeploy(db, ask("dep-1"))).toBe("asked");
    expect(await askDeploy(db, ask("dep-2"))).toBe("waiting");
    expect((await latestDeploy(db, "P-1"))?.request_id).toBe("dep-1");
  });
});

test("a deploy that went ok is not asked again for the same commit", async () => {
  await seedDeployStore(async (db) => {
    await askDeploy(db, ask("dep-1"));
    const row = await finishDeploy(db, "dep-1", "ok", "installed");
    expect(row?.state).toBe("ok");
    expect(row?.finished_at).not.toBeNull();
    expect(row?.message).toBe("installed");
    expect(await askDeploy(db, ask("dep-2"))).toBe("deployed");
  });
});

test("a failed or unconfirmed deploy is reopened by a new ask, with the new request", async () => {
  for (const state of ["failed", "needs_confirm"] as const) {
    await seedDeployStore(async (db) => {
      await askDeploy(db, ask("dep-1"));
      await finishDeploy(db, "dep-1", state, "why");
      expect(await askDeploy(db, ask("dep-2", { confirm: true }))).toBe("asked");
      const row = await latestDeploy(db, "P-1");
      expect(row).toMatchObject({
        request_id: "dep-2",
        state: "requested",
        confirm: true,
        finished_at: null,
        message: null,
      });
    });
  }
});

test("finishing a request nobody asked for finds no row", async () => {
  await seedDeployStore(async (db) => {
    expect(await finishDeploy(db, "dep-x", "failed", "x")).toBeNull();
  });
});

test("the latest deploy of a card is the most recently asked, across commits", async () => {
  await seedDeployStore(async (db) => {
    await askDeploy(db, ask("dep-1", { sha: "a".repeat(40) }));
    await finishDeploy(db, "dep-1", "ok", "m");
    await askDeploy(db, ask("dep-2", { sha: "b".repeat(40) }));
    expect((await latestDeploy(db, "P-1"))?.request_id).toBe("dep-2");
    expect(await latestDeploy(db, "P-9")).toBeNull();
  });
});

test("the store has a single initial migration", async () => {
  expect(migrationFiles().map((f) => f.version)).toEqual([1]);
});
