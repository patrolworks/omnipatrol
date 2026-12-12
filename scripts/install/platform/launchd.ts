/** The macOS side: a system daemon in `/Library/LaunchDaemons`, written as a property list and started by `launchctl`. */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Installer } from "../exec.ts";
import type { ServiceManager, Unit } from "./manager.ts";

const DAEMONS = "/Library/LaunchDaemons";

const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** One property list, with the fields a daemon needs and no secret among them. */
export function plist(unit: Unit): string {
  const env = Object.entries(unit.env ?? {});
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xml(unit.name)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...[unit.program, ...unit.args].map((part) => `    <string>${xml(part)}</string>`),
    "  </array>",
    ...(env.length === 0
      ? []
      : [
          "  <key>EnvironmentVariables</key>",
          "  <dict>",
          ...env.flatMap(([key, value]) => [`    <key>${xml(key)}</key>`, `    <string>${xml(value)}</string>`]),
          "  </dict>",
        ]),
    ...(unit.user === undefined ? [] : ["  <key>UserName</key>", `  <string>${xml(unit.user)}</string>`]),
    "  <key>WorkingDirectory</key>",
    `  <string>${xml(unit.workdir)}</string>`,
    "  <key>RunAtLoad</key>",
    `  <${unit.runAtLoad ? "true" : "false"}/>`,
    "  <key>KeepAlive</key>",
    `  <${unit.keepAlive ? "true" : "false"}/>`,
    "  <key>StandardOutPath</key>",
    `  <string>${xml(unit.logs.out)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xml(unit.logs.err)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** A file the installer writes as the administrator, and the command that makes the service read it. */
async function writeAsRoot(at: Installer, staged: string, path: string, group: string): Promise<void> {
  await at.must(["sudo", "install", "-o", "root", "-g", group, "-m", "644", staged, path], `${path} was not installed`);
}

async function stage(content: string, run: (file: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "omnipatrol-unit-"));
  const file = join(dir, "unit.plist");
  try {
    writeFileSync(file, content);
    await run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function launchd(): ServiceManager {
  const target = (name: string) => `system/${name}`;
  return {
    path: (name) => join(DAEMONS, `${name}.plist`),
    render: (unit) => ({ name: unit.name, path: join(DAEMONS, `${unit.name}.plist`), content: plist(unit) }),
    async validate(at, rendered) {
      await stage(rendered.content, async (file) => {
        const lint = await at.run(["plutil", "-lint", "-s", file]);
        if (lint.code !== 0) at.fail("the unit is not a valid property list");
        const label = (await at.run(["plutil", "-extract", "Label", "raw", "-o", "-", file])).out.trim();
        if (label !== rendered.name) at.fail(`the unit is labelled ${label || "nothing"}, not ${rendered.name}`);
        const program = (await at.run(["plutil", "-extract", "ProgramArguments.0", "raw", "-o", "-", file])).out.trim();
        if (program === "") at.fail("the unit has no program");
      });
    },
    async install(at, rendered) {
      const backup = `${rendered.path}.bak-${Date.now()}`;
      if (existsSync(rendered.path)) await at.must(["sudo", "cp", "-p", rendered.path, backup], "not copied aside");
      await at.run(["sudo", "launchctl", "bootout", target(rendered.name)]);
      await stage(rendered.content, (file) => writeAsRoot(at, file, rendered.path, "wheel"));
      if ((await at.run(["sudo", "launchctl", "bootstrap", "system", rendered.path])).code === 0) return;
      await at.run(["sudo", "launchctl", "bootout", target(rendered.name)]);
      if (!existsSync(backup)) at.fail(`${rendered.name} did not start, and there was no unit to restore`);
      await writeAsRoot(at, backup, rendered.path, "wheel");
      await at.run(["sudo", "launchctl", "bootstrap", "system", rendered.path]);
      at.fail(`${rendered.name} did not start; the previous unit is back`);
    },
    async remove(at, name) {
      await at.run(["sudo", "launchctl", "bootout", target(name)]);
      await at.run(["sudo", "rm", "-f", join(DAEMONS, `${name}.plist`)]);
    },
    async status(at, name) {
      if ((await at.run(["launchctl", "print", target(name)])).code !== 0) return "absent";
      return existsSync(join(DAEMONS, `${name}.plist`)) ? "running" : "installed";
    },
  };
}
