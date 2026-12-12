/** Whether this machine can run the sandbox image, as a `pending` item. */
import type { PendingItem } from "../../contract/config/config.ts";

/**
 * `install server` refuses to build the sandbox image on a machine of another architecture than the lock's; this says
 * so at `setup --check`, before the operator gets there. The module still installs and its board answers, but no
 * sandbox can start, so no agent runs. Reported, not blocking.
 */
export function architectureItem(locked: string, arch: string): PendingItem | null {
  if (locked === arch) return null;
  return {
    id: "platform:arch",
    title: `The sandbox image pins ${locked} binaries and this machine is ${arch}: agents cannot run here`,
    how: `install OmniPatrol on an ${locked} machine`,
    blocking: false,
  };
}
