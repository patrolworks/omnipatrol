/**
 * Where this platform keeps a CLI's login. macOS has one login keychain, read with `security`; on Linux each CLI keeps
 * its own file, and the installation says so instead of guessing a vault.
 */
import type { Installer } from "../exec.ts";

export type LoginSecret = { found: true; value: string } | { found: false; why: string };

export async function loginSecret(
  at: Installer,
  service: string,
  account: string,
  platform: string = process.platform,
): Promise<LoginSecret> {
  if (platform !== "darwin")
    return {
      found: false,
      why: `this platform has no login keychain: log in with the CLI and put the session where the installation reads it`,
    };
  const read = await at.run(["security", "find-generic-password", "-s", service, "-a", account, "-w"]);
  const value = read.out.trim();
  if (read.code !== 0 || value === "") return { found: false, why: `the login keychain has no session for ${account}` };
  return { found: true, value };
}
