/** Rows as the application reads them. */

import { nullableSeconds, seconds } from "./db.ts";
import type { Artifact, BoardRequest } from "./rows.ts";

export function requestFrom(row: Record<string, unknown>): BoardRequest {
  return {
    id: Number(row.id),
    kind: String(row.kind) as BoardRequest["kind"],
    argument: row.argument == null ? null : String(row.argument),
    repo: String(row.repo),
    issue_number: Number(row.issue_number),
    requested_at: seconds(row.requested_at),
    handled_at: nullableSeconds(row.handled_at),
    outcome: row.outcome == null ? null : String(row.outcome),
    source: row.source === "console" ? "console" : "cli",
  };
}

export function artifactFrom(row: Record<string, unknown>): Artifact {
  const data = row.data;
  return {
    artifact_id: String(row.artifact_id),
    card_id: String(row.card_id),
    execution_id: row.execution_id == null ? null : String(row.execution_id),
    kind: String(row.kind),
    sha256: String(row.sha256),
    data: data instanceof Uint8Array ? data : new Uint8Array(),
  };
}
