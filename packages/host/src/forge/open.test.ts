/** Opening repositories: an account with none of its App secrets is read mode; a partial set is rejected. */
import { expect, test } from "bun:test";
import { type Config, ConfigError } from "@omnipatrol/config";
import type { AgentRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { openRepositories, SECRETS } from "./open.ts";

function fakeConfig(project?: { owner: string; number: number; stage_field: string }): Config {
  return {
    repositories: ["o/r"],
    github: { project },
    account: () => ({ suffix: "" }),
    backend: () => ({ kind: "github" }),
    runtime: { state_dir: "/tmp/patrol-open-test-state" },
  } as unknown as Config;
}

const fullEnv = Object.fromEntries([
  ...SECRETS.map((name) => [name, "x"]),
  ["PATROL_OMNIPATROL_PROJECT_TOKEN", "x"],
  ["PATROL_OMNIPATROL_APP_KEY_FILE", "/tmp/key"],
]);

function open(config: Config, env: Record<string, string | undefined>) {
  return openRepositories(
    config,
    {} as Store,
    {} as AgentRuntime,
    env,
    () => "key",
    () => {},
  );
}

test("no App secret at all opens in read mode, with no GitHub client and no project mirror", () => {
  const opened = open(fakeConfig(), {});
  expect(opened.mode).toBe("read");
  expect(opened.mirror).toBeNull();
});

test("a partial App secret set is a ConfigError naming what is missing", () => {
  expect(() => open(fakeConfig(), { PATROL_OMNIPATROL_APP_ID: "1" })).toThrow(ConfigError);
  expect(() => open(fakeConfig(), { PATROL_OMNIPATROL_APP_ID: "1" })).toThrow(/PATROL_OMNIPATROL_APP_KEY_FILE/);
  expect(() => open(fakeConfig(), { PATROL_OMNIPATROL_APP_ID: "1" })).toThrow(/PATROL_OMNIPATROL_APP_LOGIN/);
});

test("a configured GitHub Project without an App is a ConfigError", () => {
  const project = { owner: "o", number: 1, stage_field: "Status" };
  expect(() => open(fakeConfig(project), {})).toThrow(ConfigError);
  expect(() => open(fakeConfig(project), {})).toThrow(/github\.project/);
});

test("a mixed setup — one account with an App, one without — is a ConfigError, never a silent fallback", () => {
  const config = {
    repositories: ["o/r", "p/s"],
    github: {},
    account: (repo: string) => ({ suffix: repo === "p/s" ? "_OTHER" : "" }),
    backend: () => ({ kind: "github" }),
    runtime: { state_dir: "/tmp/patrol-open-test-state" },
  } as unknown as Config;
  expect(() => open(config, fullEnv)).toThrow(ConfigError);
  expect(() => open(config, fullEnv)).toThrow("in full mode every GitHub account needs its App");
});

test("a complete App secret set opens in full mode", () => {
  const project = { owner: "o", number: 1, stage_field: "Status" };
  const opened = open(fakeConfig(project), fullEnv);
  expect(opened.mode).toBe("full");
  expect(opened.mirror).not.toBeNull();
});
