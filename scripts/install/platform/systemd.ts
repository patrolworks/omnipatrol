/** The Linux side: a system unit in `/etc/systemd/system`, enabled and started by `systemctl`. */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceManager, Unit } from "./manager.ts";

const UNITS = "/etc/systemd/system";

/** An argument as systemd reads it: quoted only when it has to be, with the two characters it escapes. */
const quote = (value: string): string =>
  /[\s"'\\]/.test(value) ? `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : value;

/** One unit file, with the fields a service needs and no secret among them. */
export function unitFile(unit: Unit): string {
  const env = Object.entries(unit.env ?? {}).map(([key, value]) => `Environment=${quote(`${key}=${value}`)}`);
  return [
    "[Unit]",
    `Description=${unit.description}`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${[unit.program, ...unit.args].map(quote).join(" ")}`,
    ...env,
    ...(unit.user === undefined ? [] : [`User=${unit.user}`]),
    `WorkingDirectory=${quote(unit.workdir)}`,
    `Restart=${unit.keepAlive ? "always" : "no"}`,
    `StandardOutput=append:${unit.logs.out}`,
    `StandardError=append:${unit.logs.err}`,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

async function stage(content: string, run: (file: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "omnipatrol-unit-"));
  const file = join(dir, "unit.service");
  try {
    writeFileSync(file, content);
    await run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function systemd(): ServiceManager {
  const unit = (name: string) => (name.endsWith(".service") ? name : `${name}.service`);
  return {
    path: (name) => join(UNITS, unit(name)),
    render: (u) => ({ name: u.name, path: join(UNITS, unit(u.name)), content: unitFile(u) }),
    async validate(at, rendered) {
      await stage(rendered.content, async (file) => {
        const analyzed = await at.run(["systemd-analyze", "verify", file]);
        // A machine without `systemd-analyze` reads the unit at `daemon-reload`; nothing else may be invented here.
        if (analyzed.code === 127) return;
        if (analyzed.code !== 0) at.fail(`the unit is not valid: ${analyzed.err.trim() || analyzed.out.trim()}`);
      });
    },
    async install(at, rendered) {
      const backup = `${rendered.path}.bak-${Date.now()}`;
      if (existsSync(rendered.path)) await at.must(["sudo", "cp", "-p", rendered.path, backup], "not copied aside");
      await stage(rendered.content, async (file) => {
        await at.must(
          ["sudo", "install", "-o", "root", "-g", "root", "-m", "644", file, rendered.path],
          "not installed",
        );
      });
      await at.must(["sudo", "systemctl", "daemon-reload"], "systemd did not reload");
      if ((await at.run(["sudo", "systemctl", "enable", "--now", unit(rendered.name)])).code === 0) return;
      await at.run(["sudo", "systemctl", "disable", "--now", unit(rendered.name)]);
      if (!existsSync(backup)) at.fail(`${rendered.name} did not start, and there was no unit to restore`);
      await at.must(
        ["sudo", "install", "-o", "root", "-g", "root", "-m", "644", backup, rendered.path],
        "not restored",
      );
      await at.must(["sudo", "systemctl", "daemon-reload"], "systemd did not reload");
      await at.run(["sudo", "systemctl", "enable", "--now", unit(rendered.name)]);
      at.fail(`${rendered.name} did not start; the previous unit is back`);
    },
    async remove(at, name) {
      await at.run(["sudo", "systemctl", "disable", "--now", unit(name)]);
      await at.run(["sudo", "rm", "-f", join(UNITS, unit(name))]);
      await at.run(["sudo", "systemctl", "daemon-reload"]);
    },
    async status(at, name) {
      const active = await at.run(["systemctl", "is-active", unit(name)]);
      if (active.out.trim() === "active") return "running";
      if (!existsSync(join(UNITS, unit(name)))) return "absent";
      return "installed";
    },
  };
}
