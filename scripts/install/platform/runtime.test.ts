import { expect, test } from "bun:test";
import { recorder } from "../testing.ts";
import { containerRuntime, engineAnswers } from "./runtime.ts";

test("the engine is chosen by the platform, never by a host name", () => {
  const darwin = recorder();
  expect(containerRuntime(darwin.at, "auto", "darwin").kind).toBe("apple");
  const linux = recorder();
  expect(containerRuntime(linux.at, "auto", "linux").kind).toBe("docker");
  expect(() => containerRuntime(recorder().at, "auto", "sunos")).toThrow("no container runtime is known");
});

test("the build goes through the port, so no step names the engine", async () => {
  const { at, lines } = recorder();
  const runtime = containerRuntime(at, "docker", "linux");
  await runtime.build("patrol-image", "/checkout/deployment/host-image");
  expect(lines()).toEqual(["docker build -t patrol-image /checkout/deployment/host-image"]);
});

test("a CLI that is not installed and a daemon that is not running are different answers", async () => {
  const missing = recorder(() => ({ code: 127, err: "not found" }));
  expect((await engineAnswers(missing.at, containerRuntime(missing.at, "docker", "linux"))).code).toBe(127);
  const stopped = recorder((argv) => (argv[1] === "info" ? { code: 1, err: "daemon not running" } : undefined));
  expect((await engineAnswers(stopped.at, containerRuntime(stopped.at, "docker", "linux"))).code).toBe(1);
  const working = recorder();
  expect((await engineAnswers(working.at, containerRuntime(working.at, "docker", "linux"))).code).toBe(0);
});
