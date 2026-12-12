import { expect, test } from "bun:test";
import { recorder } from "../testing.ts";
import { serviceManager } from "./index.ts";
import { plist } from "./launchd.ts";
import type { Unit } from "./manager.ts";
import { unitFile } from "./systemd.ts";

const unit: Unit = {
  name: "com.openshell.gateway",
  description: "the OpenShell gateway",
  program: "/usr/local/bin/openshell-gateway",
  args: ["serve", "--config", "/home/operator/.config/openshell/gateway-server.toml"],
  env: { OPENSHELL_STATE: "/home/operator/.local/state/openshell" },
  workdir: "/home/operator",
  logs: {
    out: "/home/operator/.local/state/openshell/gateway.log",
    err: "/home/operator/.local/state/openshell/gateway.err",
  },
  runAtLoad: true,
  keepAlive: true,
};

test("one unit renders a daemon for macOS and a service for Linux", () => {
  const mac = plist(unit);
  expect(mac).toContain("<key>Label</key>\n  <string>com.openshell.gateway</string>");
  expect(mac).toContain("<string>serve</string>");
  expect(mac).toContain("<key>OPENSHELL_STATE</key>");
  expect(mac).toContain("<key>KeepAlive</key>\n  <true/>");
  expect(mac).toContain("<key>StandardErrorPath</key>");

  const linux = unitFile(unit);
  expect(linux).toContain("Description=the OpenShell gateway");
  expect(linux).toContain("ExecStart=/usr/local/bin/openshell-gateway serve --config");
  expect(linux).toContain("Environment=OPENSHELL_STATE=/home/operator/.local/state/openshell");
  expect(linux).toContain("WorkingDirectory=/home/operator");
  expect(linux).toContain("Restart=always");
  expect(linux).toContain("StandardOutput=append:/home/operator/.local/state/openshell/gateway.log");
  expect(linux).toContain("WantedBy=multi-user.target");
});

test("an argument with a space is quoted for systemd, and an XML host is escaped for a plist", () => {
  const spaced: Unit = { ...unit, args: ["--path", "/tmp/a b"] };
  expect(unitFile(spaced)).toContain('ExecStart=/usr/local/bin/openshell-gateway --path "/tmp/a b"');
  const host: Unit = { ...unit, env: { URL: "https://a.example/?x=1&y=2", TEXT: "<b>" } };
  expect(plist(host)).toContain("https://a.example/?x=1&amp;y=2");
  expect(plist(host)).toContain("&lt;b&gt;");
});

test("the manager is chosen by the platform, and an unknown one fails with a sentence", () => {
  expect(serviceManager("darwin").path("x")).toBe("/Library/LaunchDaemons/x.plist");
  expect(serviceManager("linux").path("x")).toBe("/etc/systemd/system/x.service");
  expect(() => serviceManager("sunos")).toThrow("no service manager is known for sunos");
});

test("installing the unit is what the platform does, in the order the platform needs", async () => {
  const mac = recorder();
  const rendered = serviceManager("darwin").render(unit);
  await serviceManager("darwin").install(mac.at, rendered);
  expect(mac.lines().join("\n")).toContain(
    "sudo launchctl bootstrap system /Library/LaunchDaemons/com.openshell.gateway.plist",
  );

  const linux = recorder((argv) => (argv[2] === "enable" ? { code: 1 } : undefined));
  await expect(serviceManager("linux").install(linux.at, serviceManager("linux").render(unit))).rejects.toThrow(
    "did not start",
  );
  expect(linux.lines()).toContain("sudo systemctl daemon-reload");
  expect(linux.lines().some((line) => line.startsWith("sudo install -o root -g root -m 644"))).toBe(true);
});

test("a service that is not there is absent, not an exception", async () => {
  const mac = recorder((argv) => (argv[0] === "launchctl" ? { code: 1 } : undefined));
  expect(await serviceManager("darwin").status(mac.at, "x")).toBe("absent");
  const linux = recorder((argv) => (argv[1] === "is-active" ? { code: 3, out: "inactive" } : undefined));
  expect(await serviceManager("linux").status(linux.at, "x")).toBe("absent");
});
