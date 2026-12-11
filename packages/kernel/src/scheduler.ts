/** Which pending candidate turns may start now. Pure. Limits are per harness across the whole machine. */

export type Pending = { card_id: string; order: number; reviewer: boolean; slot: string; harness: string };

export function planDispatch(
  pending: readonly Pending[],
  running: Readonly<Record<string, number>>,
  limits: Readonly<Record<string, number>>,
  maxActive: number,
  active: number,
  blocked: ReadonlySet<string> = new Set(),
): Pending[] {
  const used: Record<string, number> = { ...running };
  const out: Pending[] = [];
  const ordered = [...pending].sort(
    (a, b) =>
      a.order - b.order || cmp(a.card_id, b.card_id) || Number(a.reviewer) - Number(b.reviewer) || cmp(a.slot, b.slot),
  );
  for (const item of ordered) {
    if (active + out.length >= maxActive) break;
    if (blocked.has(item.harness) || (used[item.harness] ?? 0) >= (limits[item.harness] ?? 1)) continue;
    used[item.harness] = (used[item.harness] ?? 0) + 1;
    out.push(item);
  }
  return out;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
