/**
 * Which implementation of the two ports this machine gets. `auto` is the platform the process runs on; a platform with
 * no implementation fails with a sentence instead of guessing.
 */

import { launchd } from "./launchd.ts";
import type { ServiceManager } from "./manager.ts";
import { systemd } from "./systemd.ts";

export { retirePackageGateway } from "./agent.ts";
export { type LoginSecret, loginSecret } from "./keychain.ts";
export { launchd, plist } from "./launchd.ts";
export type { RenderedUnit, ServiceManager, Unit } from "./manager.ts";
export { containerRuntime, engineAnswers, engineEnv, imagePresent } from "./runtime.ts";
export { systemd, unitFile } from "./systemd.ts";

export function serviceManager(platform: string = process.platform): ServiceManager {
  if (platform === "darwin") return launchd();
  if (platform === "linux") return systemd();
  throw new Error(`no service manager is known for ${platform}`);
}
