/** Shared settings for the live tests (`PATROL_LIVE=1`). Nothing here runs without that flag. */

import { join } from "node:path";
import { loadVersions } from "@omnipatrol/config";

export const ROOT = join(import.meta.dir, "../../../..");
export const LIVE = process.env.PATROL_LIVE === "1";
export const LIVE_IMAGE = process.env.PATROL_IMAGE ?? loadVersions(join(ROOT, "deployment/versions.lock.yaml")).image;
export const LIVE_REPO = process.env.PATROL_LIVE_REPO ?? "owner/sandbox";
export const LIVE_SHA = process.env.PATROL_LIVE_SHA ?? "fa83b1b3261b6d1b2c18dde7071f7cc0e5804a2d";

/** The value of `env[name]`, or throws so a misconfigured live run fails loudly instead of passing. */
export function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export async function waitFor<T>(
  probe: () => Promise<T>,
  done: (value: T) => boolean,
  attempts: number,
  delayMs: number,
): Promise<T> {
  let value = await probe();
  for (let i = 1; i < attempts && !done(value); i += 1) {
    await Bun.sleep(delayMs);
    value = await probe();
  }
  return value;
}
