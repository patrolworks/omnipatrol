/** Required checks of a delivery as memory: a failure, then its resolution or its replacement, each once. */

import { sha256Hex } from "@omnipatrol/kernel";
import type { CheckSummary } from "../forge/ports.ts";
import type { Card } from "../store/rows.ts";
import { type Bridge, encode, work } from "./context.ts";
import { retainOp } from "./outbox.ts";

type Occurrence = { sha: string; check_name: string; sequence: number; state: string; run: string | null };
const deliveryOf = (item: Card) => (item.pr_number == null ? item.card_id : `pr:${item.pr_number}`);
const activeFailure = ({ state }: Occurrence) => state === "failure" || state === "retrying";

async function rows(bridge: Bridge, item: Card): Promise<Occurrence[]> {
  return bridge.store.q.all<Occurrence>(
    "SELECT * FROM ci_events WHERE card_id = ? AND delivery = ?",
    item.card_id,
    deliveryOf(item),
  );
}

/**
 * Compares what the forge reports now with what was already written, and writes what changed. `sha` null closes every
 * open failure of the delivery (cancelled, closed or merged).
 */
export async function reconcileCiMemory(
  bridge: Bridge,
  item: Card,
  sha: string | null,
  checks?: CheckSummary,
): Promise<void> {
  if (!bridge.memory?.enabled) return;
  const delivery = deliveryOf(item);
  await bridge.store.tx(async () => {
    const previous = await rows(bridge, item);
    const change = async (
      head: string,
      name: string,
      state: "failure" | "resolved" | "superseded",
      old?: Occurrence,
      runId?: string,
    ) => {
      const sequence = (old?.sequence ?? 0) + 1;
      const key = sha256Hex(encode(JSON.stringify([item.repo, item.issue_number, delivery, head, name])));
      await bridge.store.q.run(
        `INSERT INTO ci_events(card_id, delivery, sha, check_name, sequence, state, run)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(card_id, delivery, sha, check_name)
        DO UPDATE SET sequence = excluded.sequence, state = excluded.state, run = excluded.run`,
        item.card_id,
        delivery,
        head,
        name,
        sequence,
        state,
        runId ?? old?.run ?? null,
      );
      for (const op of retainOp(
        bridge,
        item,
        `ci-event:${key}:${sequence}`,
        `ci-${state}`,
        `Required check ${name} on issue #${item.issue_number} at ${head} is ${state}.`,
        state === "failure" ? ["phase:build"] : [],
        { ci_key: key, ci_sequence: sequence, check: name, sha: head, delivery },
      ))
        await bridge.store.insertOutbox(op);
    };
    const required = new Set(bridge.config.requiredChecks(item.repo));
    for (const old of previous) {
      if (!activeFailure(old)) continue;
      const state = checks?.states?.[old.check_name];
      if (old.sha !== sha || !required.has(old.check_name)) await change(old.sha, old.check_name, "superseded", old);
      else if (state === "success" || checks?.state === "success") await change(sha, old.check_name, "resolved", old);
      else if (old.state === "failure" && state === "pending") {
        await bridge.store.q.run(
          "UPDATE ci_events SET state = 'retrying' WHERE card_id = ? AND delivery = ? AND sha = ? AND check_name = ?",
          item.card_id,
          delivery,
          sha,
          old.check_name,
        );
      }
    }
    if (!sha) return;
    for (const name of new Set(checks?.failed ?? [])) {
      if (!required.has(name) || (checks?.states ? checks.states[name] !== "failure" : checks?.state !== "failure"))
        continue;
      const old = previous.find((row) => row.sha === sha && row.check_name === name);
      const runId = checks?.runIds?.[name];
      if (old?.state === "failure" && (!runId || old.run === runId)) continue;
      change(sha, name, "failure", old, runId);
    }
  });
}

/** An open failure is followed until it resolves, also while the card sits in a phase that does not poll CI. */
export async function monitorCiMemory(bridge: Bridge, item: Card): Promise<void> {
  if (!bridge.memory?.enabled || !item.candidate_sha) return;
  const sha = item.candidate_sha;
  if (!(await rows(bridge, item)).some(activeFailure)) return;
  await reconcileCiMemory(bridge, item, sha);
  if (!(await rows(bridge, item)).some((row) => row.sha === sha && activeFailure(row))) return;
  const checks = await bridge.code.checks(item.repo, sha, bridge.config.requiredChecks(item.repo));
  const current = await work(bridge, item.card_id);
  if (current.candidate_sha === sha && deliveryOf(current) === deliveryOf(item)) {
    await reconcileCiMemory(bridge, current, sha, checks);
  }
}
