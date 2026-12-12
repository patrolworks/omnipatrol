import { type BuildQuotaHold, isBuildDelivery, view } from "@omnipatrol/kernel";
import { activeQuotas } from "./board.ts";
import { CLOSURE_COLUMNS } from "./columns.ts";
import type { StoreDb } from "./context.ts";
import { date, seconds } from "./db.ts";
import { roundOf } from "./flow.ts";
import type { Card } from "./rows.ts";

type RoundCursor = Pick<Card, "card_id" | "generation" | "cursor">;

export type BuildQuotaClosure = BuildQuotaHold & {
  card_id: string;
  generation: number;
  attempt: number;
  closed_at: number;
  delivery_execution_id: string;
};

export type BuildQuotaBatch = {
  expected: RoundCursor;
  slots: readonly string[];
  maxInfraRetries: number;
  holds: readonly BuildQuotaHold[];
  harnessFor: (slot: string) => string;
};

export function isActiveBuildRound(item: Card | null, expected: RoundCursor): item is Card {
  return (
    item !== null &&
    (item.state === "dispatch" || item.state === "running") &&
    item.card_id === expected.card_id &&
    item.generation === expected.generation &&
    item.cursor.stage === "build" &&
    expected.cursor.stage === "build" &&
    item.cursor.attempt === expected.cursor.attempt
  );
}

export async function buildQuotaClosures(
  db: StoreDb,
  cardId: string,
  generation: number,
  attempt: number,
): Promise<BuildQuotaClosure[]> {
  const rows = await db.q.all<Record<string, unknown>>(
    `SELECT ${CLOSURE_COLUMNS} FROM build_quota_closures WHERE card_id = ? AND generation = ? AND attempt = ? ORDER BY slot`,
    cardId,
    generation,
    attempt,
  );
  return rows.map((row) => ({
    card_id: String(row.card_id),
    generation: Number(row.generation),
    attempt: Number(row.attempt),
    slot: String(row.slot),
    infra_retry: Number(row.infra_retry),
    harness: String(row.harness),
    reason: String(row.reason),
    until: seconds(row.until),
    closed_at: seconds(row.closed_at),
    delivery_execution_id: String(row.delivery_execution_id),
  }));
}

export async function closeBuildQuotaSlots(db: StoreDb, batch: BuildQuotaBatch): Promise<void> {
  await db.tx(async () => {
    const item = await db.getCard(batch.expected.card_id);
    if (!isActiveBuildRound(item, batch.expected)) return;
    const {
      card_id,
      generation,
      cursor: { attempt },
    } = item;
    const executions = await roundOf(db, card_id, generation, "build", attempt);
    const { dispatch } = view("build", batch.slots, executions, batch.maxInfraRetries);
    const deliveries = executions.filter(isBuildDelivery);
    const quotas = await activeQuotas(db);
    const now = db.now();
    for (const hold of batch.holds) {
      const { slot, infra_retry, harness } = hold;
      const want = dispatch.find((request) => request.slot === slot && request.infra_retry === infra_retry);
      if (!want || batch.harnessFor(slot) !== harness) continue;
      const quota = quotas[harness];
      if (!quota || quota.until <= now || quota.until !== hold.until || quota.reason !== hold.reason) continue;
      const delivered = deliveries.find((execution) => execution.slot !== slot);
      if (!delivered) continue;
      await db.q.run(
        `INSERT INTO build_quota_closures
          (card_id, generation, attempt, slot, infra_retry, harness, reason, expires_at, closed_at, execution_id)
         VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (card_id, generation, attempt, slot) DO NOTHING`,
        card_id,
        generation,
        attempt,
        slot,
        infra_retry,
        harness,
        quota.reason,
        date(quota.until),
        date(now),
        delivered.execution_id,
      );
    }
  });
}
