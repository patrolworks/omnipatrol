/**
 * A service the installation runs, described once and rendered by the platform: a launchd daemon on macOS, a systemd
 * system unit on Linux. Nothing outside this folder writes a unit file or names an operator command.
 */
import type { Installer } from "../exec.ts";

export type Unit = {
  /** The name the platform knows the service by: `com.openshell.gateway`, `omnipatrol-gateway`. */
  name: string;
  description: string;
  /** The program and its arguments, absolute. */
  program: string;
  args: readonly string[];
  /** Non-secret settings only: a secret reaches a service through a file, never through a unit. */
  env?: Readonly<Record<string, string>>;
  workdir: string;
  /** The account the service runs as; absent means the account that installs it. */
  user?: string;
  /** Where the program's two streams go; both are appended to. */
  logs: { out: string; err: string };
  runAtLoad: boolean;
  keepAlive: boolean;
};

export type RenderedUnit = { name: string; path: string; content: string };

export type ServiceManager = {
  /** Where the unit is written, so a caller can say it or compare it. */
  path(name: string): string;
  /** The unit as this platform reads it, with the file and its content. */
  render(unit: Unit): RenderedUnit;
  /** Refuses a unit this platform would not accept; the reason is what it said. */
  validate(at: Installer, rendered: RenderedUnit): Promise<void>;
  /** Installs and starts it, replacing what runs now only after the new unit is in place. */
  install(at: Installer, rendered: RenderedUnit): Promise<void>;
  remove(at: Installer, name: string): Promise<void>;
  /** `installed`, `running` or `absent`, as one word, from the platform's own answer. */
  status(at: Installer, name: string): Promise<string>;
};
