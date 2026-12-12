/**
 * The small, shared half of the installer: a runner that can say what it would do, a prompt that reads the terminal
 * without echoing, and the file writes that keep a secret private.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadVersions, type Versions } from "@omnipatrol/config";

export type Result = { code: number; out: string; err: string };

export type Installer = {
  /** Where the checkout is. */
  root: string;
  /** The config and secrets folder: `~/.config/patrol`. */
  configDir: string;
  /** True when the caller asked `--dry-run`: every change is printed, nothing runs. */
  dryRun: boolean;
  /** Runs one command, or prints it and answers zero under `--dry-run`. */
  run(
    argv: readonly string[],
    options?: { env?: Record<string, string>; stdin?: string; inherit?: boolean },
  ): Promise<Result>;
  /** Runs a command and refuses to continue when it fails. */
  must(
    argv: readonly string[],
    what: string,
    options?: { env?: Record<string, string>; inherit?: boolean },
  ): Promise<string>;
  say(line: string): void;
  fail(message: string): never;
  /** Reads a line from the terminal, without echo when `secret`. */
  ask(label: string, options?: { secret?: boolean; fallback?: string }): string;
  /** Writes `NAME=value` in a private file of the installation, replacing the name if it is there. */
  putSecret(path: string, name: string, value: string): void;
  /** A copy `source` at `destination` with mode 0600, keeping a `.bak-<stamp>` of what was there. */
  putFile(source: string, destination: string): void;
};

/**
 * Where a command may live: what the caller had, plus the folders a person's tools are installed in. The installer runs
 * the machine's own binaries, never a shell function from someone's profile, so the list is written here and not read
 * from a startup file.
 */
export function commandPath(home: string, current = ""): string {
  const dirs = [...current.split(":"), join(home, ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin"];
  return [...new Set(dirs.filter((dir) => dir !== ""))].join(":");
}

const stamp = (): string => new Date().toISOString().replace(/\D/g, "").slice(0, 14);

export function installer(root: string, home: string, dryRun: boolean): Installer {
  const say = (line: string) => process.stdout.write(`${line}\n`);
  const configDir = join(home, ".config/patrol");
  return {
    root,
    configDir,
    dryRun,
    say,
    fail(message: string): never {
      process.stderr.write(`ERROR: ${message}\n`);
      throw new Error(message);
    },
    async run(argv, options = {}) {
      if (dryRun) {
        say(`  [dry-run] ${argv.join(" ")}`);
        return { code: 0, out: "", err: "" };
      }
      let child: Bun.Subprocess<"ignore" | "inherit" | Uint8Array, "pipe" | "inherit", "pipe" | "inherit">;
      const spawnEnv = { PATH: commandPath(home, process.env.PATH), HOME: process.env.HOME ?? home, ...options.env };
      try {
        if (options.inherit) {
          child = Bun.spawn([...argv], {
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
            env: spawnEnv,
          });
        } else {
          child = Bun.spawn([...argv], {
            stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
            stdout: "pipe",
            stderr: "pipe",
            env: spawnEnv,
          });
        }
      } catch {
        // A command this machine does not have is an answer, not a crash: the doctor says so with a FAIL.
        return { code: 127, out: "", err: `${argv[0] ?? ""} is not on this machine` };
      }
      if (options.inherit) {
        return { code: await child.exited, out: "", err: "" };
      }
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, out, err };
    },
    async must(argv, what, options = {}) {
      const result = await this.run(argv, options);
      if (result.code !== 0) this.fail(`${what}: ${result.err.trim().split("\n").at(-1) ?? `exit ${result.code}`}`);
      return result.out;
    },
    /**
     * A line from the terminal. The value is read by the shell, which is the only way to type without echo; it never
     * becomes an argument of this process.
     */
    ask(label, options = {}) {
      process.stdout.write(`  ${label}${options.fallback === undefined ? "" : ` [${options.fallback}]`}: `);
      const read = options.secret ? ["-rs"] : ["-r"];
      const done = Bun.spawnSync({
        cmd: ["bash", "-c", `IFS= read ${read[0]} value; printf "%s" "$value"`],
        stdin: "inherit",
        stdout: "pipe",
        stderr: "ignore",
      });
      if (done.exitCode !== 0) throw new Error("could not read the terminal");
      const value = done.stdout.toString().replace(/\s+/g, "");
      return value === "" && options.fallback !== undefined ? options.fallback : value;
    },
    putSecret(path, name, value) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const kept = existsSync(path)
        ? readFileSync(path, "utf8")
            .split(/\r?\n/)
            .filter((line) => line !== "" && !line.startsWith(`${name}=`))
        : [];
      const temporary = `${path}.tmp`;
      writeFileSync(temporary, `${[...kept, `${name}=${value}`].join("\n")}\n`, { mode: 0o600 });
      renameSync(temporary, path);
      chmodSync(path, 0o600);
      say(`  ${name} saved in ${path}`);
    },
    putFile(source, destination) {
      if (existsSync(destination) && readFileSync(destination).equals(readFileSync(source))) {
        say(`  already up to date: ${destination}`);
        return;
      }
      if (existsSync(destination)) {
        const backup = `${destination}.bak-${stamp()}`;
        writeFileSync(backup, readFileSync(destination), { mode: 0o600 });
        say(`  previous version kept in ${backup}`);
      }
      if (dryRun) {
        say(`  [dry-run] install -m 600 ${source} ${destination}`);
        return;
      }
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, readFileSync(source), { mode: 0o600 });
      chmodSync(destination, 0o600);
      say(`  written: ${destination}`);
    },
  };
}

/** The lock file of the checkout, read by the schema the module already has: versions, image and architecture. */
const lockOf = (root: string) => loadVersions(join(root, "deployment/versions.lock.yaml"));

/** The image the installation runs: `image: openshell/sandbox-from:…`. */
export function imageOf(root: string): string {
  return lockOf(root).image;
}

/** The architecture the image's pinned binaries need; a machine of another one cannot run it. */
export function architectureOf(root: string): Versions["architecture"] {
  return lockOf(root).architecture;
}

/**
 * The deployment artifacts carry placeholders, never a machine's paths: this renders one for the account
 * running the installation. Nothing else may know where a home lives.
 */
export function renderForMachine(text: string, home: string, user: string): string {
  return text.replaceAll("__HOME__", home).replaceAll("__USER__", user);
}
