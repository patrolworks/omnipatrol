/**
 * Where a tick spends its time: one `tick.timing` line for each tick that dispatched or accepted something, or
 * took long. It belongs to no card, so it stays on stderr.
 */

import type { Logger } from "../log.ts";

export const TICK_STEPS = [
  "sync",
  "mirror",
  "discover",
  "reviews",
  "improve",
  "progress",
  "round",
  "dispatch",
  "outbox",
  "labels",
  "release",
] as const;
export type TickStep = (typeof TICK_STEPS)[number];

/** A tick that moved nothing is only worth a line when it was slow. */
const SLOW_MS = 5000;

export class TickTimer {
  private readonly started = performance.now();
  private readonly spent = new Map<TickStep, number>();

  /** Runs `body` and adds its time to the step, whether it succeeds or throws. */
  async time<T>(step: TickStep, body: () => Promise<T>): Promise<T> {
    const from = performance.now();
    try {
      return await body();
    } finally {
      this.spent.set(step, (this.spent.get(step) ?? 0) + performance.now() - from);
    }
  }

  report(log: Logger, dispatched: number, accepted: number): void {
    const total = performance.now() - this.started;
    if (dispatched + accepted === 0 && total < SLOW_MS) return;
    log.info("tick.timing", {
      total_ms: Math.round(total),
      dispatched,
      accepted,
      ...Object.fromEntries(TICK_STEPS.map((step) => [`${step}_ms`, Math.round(this.spent.get(step) ?? 0)])),
    });
  }
}
