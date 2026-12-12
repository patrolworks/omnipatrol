/** In-memory stand-in for the tracepatrol memory client. */

import { type MemoryRecord, MemoryUnavailable, type Recalled } from "@omnipatrol/host";

export class FakeMemory {
  readonly enabled = true;
  lessons: string[];
  readonly queries: [string, string, string][] = [];
  readonly retained: (MemoryRecord & { repo: string })[] = [];
  down = false;
  /** Awaited inside `recall`, so a test can hold the query open. */
  delay: (() => Promise<void>) | null = null;

  constructor(lessons = ["Reviewers here flag missing zero-division tests"]) {
    this.lessons = [...lessons];
  }

  async recall(repo: string, query: string, phase: "spec" | "plan" | "build"): Promise<Recalled[]> {
    this.queries.push([repo, query, phase]);
    if (this.down) throw new MemoryUnavailable("tracepatrol down");
    await this.delay?.();
    return this.lessons.map((text, index) => ({
      documentId: `d-${index}`,
      kind: "finding",
      when: "2026-11-20",
      text,
      proofCount: 1,
    }));
  }

  async retain(repo: string, items: MemoryRecord[]): Promise<void> {
    if (this.down) throw new MemoryUnavailable("tracepatrol down");
    for (const item of items) this.retained.push({ ...item, repo });
  }

  async check(): Promise<string | null> {
    return this.down ? "down" : null;
  }
}
