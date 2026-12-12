import { type BuildQuotaHold, buildQuotaView, view } from "@omnipatrol/kernel";
import { identityNames, redactIdentity } from "../plugin/index.ts";
import type { Card, Execution } from "../store/rows.ts";
import { redact } from "../tracepatrol/redact.ts";
import { type Bridge, isoUtc, pick, workflowOf } from "./context.ts";
import type { CandidateRow } from "./trace.ts";

const FIX_SLOT = /^fix-slot:([A-C])$/;

/** The Build slot a `/fix` round may dispatch. Null runs every configured slot. */
export function fixSlot(feedback: readonly string[]): string | null {
  for (const line of feedback) {
    const found = FIX_SLOT.exec(line.trim());
    if (found?.[1]) return found[1];
  }
  return null;
}

function buildSlots(bridge: Bridge, item: Card): readonly string[] {
  const configured = workflowOf(bridge, item).stage("Build").slots;
  const slot = fixSlot(item.feedback);
  if (slot == null) return configured;
  return configured.filter((name) => name === slot);
}

export async function buildQuotaRound(bridge: Bridge, item: Card) {
  const {
    card_id,
    generation,
    cursor: { attempt },
  } = item;
  const slots = buildSlots(bridge, item);
  const executions = await bridge.store.round(card_id, generation, "build", attempt);
  const base = view("build", slots, executions, workflowOf(bridge, item).max_infra_retries);
  const quotas = await bridge.store.activeQuotas();
  const holds: BuildQuotaHold[] = [];
  for (const want of base.dispatch) {
    const quota = quotas[(await pick(bridge, want.stage, want.slot, item)).harness];
    if (quota) {
      const { harness, until, reason } = quota;
      holds.push({ harness, until, reason, slot: want.slot, infra_retry: want.infra_retry });
    }
  }
  const closures = await bridge.store.buildQuotaClosures(card_id, generation, attempt);
  return { base, view: buildQuotaView(base, executions, holds, closures), slots };
}

export async function buildCommentNotes(
  bridge: Bridge,
  item: Card,
  attempt: number,
  executions: readonly Execution[],
  reveal: boolean,
) {
  const names = reveal
    ? []
    : identityNames([
        ...workflowOf(bridge, item).stage("Build").candidates,
        ...executions,
        ...executions.flatMap(({ harness, model_effective }) =>
          model_effective ? [{ harness, model: model_effective }] : [],
        ),
      ]);
  const reason = (text: string) => redactIdentity(redact(text), names);
  const closures = await bridge.store.buildQuotaClosures(item.card_id, item.generation, attempt);
  const active =
    item.cursor.stage === "build" &&
    item.cursor.attempt === attempt &&
    (item.state === "dispatch" || item.state === "running");
  const viewOf = active && !reveal ? (await buildQuotaRound(bridge, item)).view : null;
  const waiting = viewOf?.quotaWaits ?? [];
  const rows: CandidateRow[] = [];
  for (const [state, holds] of [
    ["no delivery due to quota", closures],
    ["waiting for quota", waiting],
  ] as const) {
    for (const hold of holds) {
      rows.push({
        slot: hold.slot,
        role: "producer",
        state,
        seconds: null,
        tokens: 0,
        identity: null,
        note: `Until ${isoUtc(hold.until)} · ${reason(hold.reason).slice(0, 160)}`,
      });
    }
  }
  return { reason, rows, quotaOnly: waiting.length > 0 && !viewOf?.dispatch.length && !viewOf?.running.length };
}
