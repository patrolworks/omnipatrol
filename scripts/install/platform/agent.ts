/**
 * The service a package manager installs for the same gateway. Two of them would share the port and the state folder, so
 * the installation retires the package manager's one before putting its own unit in place.
 */
import type { Installer } from "../exec.ts";

/** The label the package manager gives the gateway. It is the platform's own name, so it lives here. */
export const PACKAGE_GATEWAY_AGENT = "sh.brew.openshell";

export async function retirePackageGateway(
  at: Installer,
  platform: string = process.platform,
): Promise<"retired" | "absent" | "not-applicable"> {
  if (platform !== "darwin") return "not-applicable";
  const agent = `gui/${process.getuid?.() ?? 0}/${PACKAGE_GATEWAY_AGENT}`;
  const printed = await at.run(["launchctl", "print", agent]);
  if (printed.code !== 0) return "absent";
  await at.run(["launchctl", "bootout", agent]);
  await at.run(["launchctl", "disable", agent]);
  return "retired";
}
