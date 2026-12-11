/**
 * Where `omnipatrol.yaml` is. The deploy writes it in the installation's private folder and the services read it from
 * there; `PATROL_OMNIPATROL_CONFIG` points somewhere else, and nothing assumes the checkout is around.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export const CONFIG_ENV = "PATROL_OMNIPATROL_CONFIG";

export function configPath(env: Record<string, string | undefined> = process.env): string {
  const named = env[CONFIG_ENV];
  if (named !== undefined && named.trim() !== "") return resolve(named);
  const home = env.HOME;
  if (home === undefined || home === "")
    throw new Error("HOME is not set: the configuration lives in ~/.config/patrol");
  return resolve(home, ".config/patrol", "omnipatrol.yaml");
}

/**
 * The release this code belongs to: the folder that carries `patrol.module.json`. The deploy runs every command and every
 * service from there, and the paths of the configuration (`rubrics/`, `plugins/`, the policy) are relative to it, never
 * to the private folder the configuration file lives in.
 */
export function moduleRoot(start: string = process.cwd()): string {
  let at = resolve(start);
  for (;;) {
    if (existsSync(join(at, "patrol.module.json"))) return at;
    const above = resolve(at, "..");
    if (above === at) throw new Error(`no patrol.module.json above ${resolve(start)}`);
    at = above;
  }
}
