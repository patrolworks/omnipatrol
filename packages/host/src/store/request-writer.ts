/** The only write door of the console: it inserts into `board_requests` and reads it back, nothing else. */

import type { CommandKind } from "@omnipatrol/kernel";
import { Db, seconds } from "./db.ts";

export type RequestWriter = {
  add(request: {
    kind: CommandKind;
    repo: string;
    issue_number: number;
    argument: string | null;
    source: "console";
  }): Promise<number>;
  outcome(id: number): Promise<{ handled_at: number | null; outcome: string | null } | null>;
  close(): Promise<void>;
};

export function openRequests(url: string, clock: () => number = () => Math.floor(Date.now() / 1000)): RequestWriter {
  const db = new Db(url);
  return {
    async add(request) {
      const row = await db.q.get<{ id: number }>(
        "INSERT INTO board_requests (kind, repo, issue_number, requested_at, argument, source) VALUES (?,?,?,?,?,?) RETURNING id",
        request.kind,
        request.repo,
        request.issue_number,
        new Date(clock() * 1000),
        request.argument,
        request.source,
      );
      return Number(row?.id);
    },
    async outcome(id) {
      const row = await db.q.get<{ handled_at: Date | null; outcome: string | null }>(
        "SELECT handled_at, outcome FROM board_requests WHERE id = ?",
        id,
      );
      return row ? { handled_at: row.handled_at == null ? null : seconds(row.handled_at), outcome: row.outcome } : null;
    },
    async close() {
      await db.close();
    },
  };
}
