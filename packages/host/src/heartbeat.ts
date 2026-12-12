/**
 * The bridge heartbeat: `<state_dir>/bridge.alive`, rewritten as the bridge loops. Its first word is the mode
 * the bridge is running in (`read` or `full`), so beside commands and the API — which never see the bridge's
 * secrets — read the mode from here instead of guessing it from their own environment.
 */
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BridgeMode } from "./forge/mode.ts";

export const HEARTBEAT_FILE = "bridge.alive";

/** Where the bridge heartbeat lives inside a state directory. */
export function bridgeHeartbeatPath(stateDir: string): string {
  return join(stateDir, HEARTBEAT_FILE);
}

/** Stamp the heartbeat now (0600): the mode word, then the UTC ISO time. Returns the path written. */
export function writeBridgeHeartbeat(stateDir: string, now: Date = new Date(), mode: BridgeMode = "full"): string {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = bridgeHeartbeatPath(stateDir);
  writeFileSync(path, `${mode} ${now.toISOString()}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/** The heartbeat's mtime in epoch ms, or null when no heartbeat file is there. */
export function bridgeHeartbeatMtime(stateDir: string): number | null {
  try {
    return statSync(bridgeHeartbeatPath(stateDir)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * The mode the running bridge stamped, or null when the heartbeat is missing, stale (older than three polls), or
 * carries no mode word — a heartbeat without a mode word has no mode to read. A null mode is never
 * guessed: beside commands and the API refuse writes they cannot prove are allowed.
 */
export function readBridgeMode(stateDir: string, pollSeconds: number, nowMs: number = Date.now()): BridgeMode | null {
  const mtime = bridgeHeartbeatMtime(stateDir);
  if (mtime === null || nowMs - mtime > 3 * pollSeconds * 1000) return null;
  try {
    const word = readFileSync(bridgeHeartbeatPath(stateDir), "utf8").trim().split(/\s+/)[0];
    return word === "read" || word === "full" ? word : null;
  } catch {
    return null;
  }
}
