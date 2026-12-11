/**
 * The machine an installation touches, as far as the installer is allowed to know it: the container engine and the
 * service manager. Every platform name lives in this folder; the steps of `install` and `doctor` describe what they want
 * and never say which operating system reads it.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { type ContainerRuntime, type RuntimeChoice, runtimeOf } from "../../../contract/runtime/index.ts";
import type { Installer, Result } from "../exec.ts";

/**
 * The container engine of this machine. `auto` resolves by the platform, the one way the family allows; the CLI name of
 * a docker-compatible binary comes from the environment the contract documents.
 */
export function containerRuntime(
  at: Installer,
  choice: RuntimeChoice = "auto",
  platform: string = process.platform,
): ContainerRuntime {
  return runtimeOf(choice, (argv) => at.run([...argv]), process.env, platform);
}

/**
 * What a service needs in its environment to reach the engine. Docker listens on a socket that macOS keeps in the user's
 * folder; on Linux the default is where every client looks, so nothing is added.
 */
export function engineEnv(platform: string = process.platform, home: string = homedir()): Record<string, string> {
  return platform === "darwin" ? { DOCKER_HOST: `unix://${join(home, ".docker/run/docker.sock")}` } : {};
}

/** Whether an image is already here: the port describes containers, so the adapter asks the CLI it owns. */
export async function imagePresent(at: Installer, runtime: ContainerRuntime, reference: string): Promise<boolean> {
  return (await at.run([runtime.cli, "image", "inspect", reference])).code === 0;
}

/**
 * Whether the engine answers. The port describes containers, not the daemon behind them, so the adapter asks the binary
 * it owns: a CLI that is not installed and a daemon that is not running are different failures to report.
 */
export async function engineAnswers(at: Installer, runtime: ContainerRuntime): Promise<Result> {
  const version = await at.run([runtime.cli, "--version"]);
  if (version.code !== 0) return version;
  return runtime.kind === "docker" ? at.run([runtime.cli, "info"]) : version;
}
