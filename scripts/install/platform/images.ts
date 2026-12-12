/**
 * What the OpenShell driver leaves on disk. A prepared rootfs is one image version, several gigabytes each, and the
 * driver makes a new one per image without removing the old: the installer keeps the newest ones and says how big the
 * folder got.
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Installer } from "../exec.ts";

export type SandboxState = {
  /** The state folder of the driver, or null when this platform's driver keeps none. */
  driver: string | null;
  /** Where the prepared rootfs of each image version lives. */
  prepared: string | null;
  /** Where the sandboxes live: a folder with anything in it means work in flight. */
  sandboxes: string | null;
};

/** The state the OpenShell driver of this platform writes. Only the vm driver prepares rootfs images. */
export function sandboxState(platform: string = process.platform, home: string = homedir()): SandboxState {
  if (platform !== "darwin") return { driver: null, prepared: null, sandboxes: null };
  const driver = join(home, ".local/state/openshell/vm-driver");
  return { driver, prepared: join(driver, "images"), sandboxes: join(driver, "sandboxes") };
}

/**
 * The bytes a folder holds, or zero when it is not there. A prepared rootfs is a sparse file: what it takes from the disk
 * is its allocated blocks, not its apparent length, and that is the number a limit is about.
 */
export function bytesOf(path: string): number {
  if (!existsSync(path)) return 0;
  const found = statSync(path);
  if (!found.isDirectory()) return found.blocks > 0 ? found.blocks * 512 : found.size;
  return readdirSync(path).reduce((total, name) => total + bytesOf(join(path, name)), 0);
}

/** The prepared rootfs of each image version, newest first: `sandbox-prepared-rootfs-…`. */
export function preparedRootfs(images: string | null): string[] {
  if (images === null || !existsSync(images)) return [];
  return readdirSync(images)
    .filter((name) => name.startsWith("sandbox-prepared-rootfs-"))
    .map((name) => ({ name, at: statSync(join(images, name)).mtimeMs }))
    .sort((left, right) => right.at - left.at)
    .map(({ name }) => join(images, name));
}

/**
 * Whether nothing is running: no sandbox process and no sandbox folder with anything in it. A driver that prepares
 * nothing is idle by definition.
 */
export async function sandboxesIdle(at: Installer, state: SandboxState): Promise<boolean> {
  const running = await at.run(["pgrep", "-f", "--", "--internal-run-vm"]);
  if (running.code === 0) return false;
  const sandboxes = state.sandboxes;
  if (sandboxes === null || !existsSync(sandboxes)) return true;
  return readdirSync(sandboxes).length === 0;
}

/** How many prepared images an installation keeps: the one it runs and the one before it. */
export const KEEP_PREPARED = 2;
/** Above this, the folder is worth a word from the doctor. */
export const STATE_LIMIT_BYTES = 20 * 1024 ** 3;

/**
 * Removes all but the newest `keep` prepared rootfs, and only when nothing is running: the driver's own state, its TLS
 * material and the sandboxes are never touched.
 */
export async function keepNewestPrepared(
  at: Installer,
  state: SandboxState,
  keep = KEEP_PREPARED,
): Promise<{ removed: string[]; kept: string[] }> {
  const prepared = preparedRootfs(state.prepared);
  const kept = prepared.slice(0, keep);
  if (prepared.length <= keep) return { removed: [], kept };
  if (!(await sandboxesIdle(at, state))) return { removed: [], kept };
  const removed: string[] = [];
  for (const path of prepared.slice(keep)) {
    if (at.dryRun) {
      at.say(`  [dry-run] would remove ${path}`);
      continue;
    }
    rmSync(path, { recursive: true, force: true });
    removed.push(path);
  }
  return { removed, kept };
}
