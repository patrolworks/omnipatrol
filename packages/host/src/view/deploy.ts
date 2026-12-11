/** The last deploy asked of a card, turned into the status the console shows. */

import type { DeployRow } from "../store/deploys.ts";
import type { DeployView } from "./types.ts";

const STATUS: Record<DeployRow["state"], DeployView["status"]> = {
  requested: "requested",
  ok: "ok",
  needs_confirm: "confirm",
  failed: "failed",
};

export function deployOf(row: DeployRow | null): DeployView {
  if (!row) return { status: "none", message: "", sha: null, at: null };
  return {
    status: STATUS[row.state],
    message: row.message ?? "",
    sha: row.sha,
    at: row.finished_at ?? row.requested_at,
  };
}
