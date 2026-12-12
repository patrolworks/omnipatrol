import { describe, expect, test } from "bun:test";
import { authorize, type Command, parse, validate } from "./commands.ts";

const exact: Array<[string, Command]> = [
  ["/start", { kind: "start", arg: null }],
  ["/start fast", { kind: "start", arg: "fast" }],
  ["/approve r-1", { kind: "approve", arg: "r-1" }],
  ["/retry", { kind: "retry", arg: null }],
  ["/revise do it", { kind: "revise", arg: "do it" }],
  ["/restart spec", { kind: "restart", arg: "spec" }],
  ["/restart plan", { kind: "restart", arg: "plan" }],
  ["/restart build", { kind: "restart", arg: "build" }],
  ["/stop", { kind: "stop", arg: null }],
  ["/fix", { kind: "fix", arg: null }],
  ["/review", { kind: "review", arg: null }],
  ["/deploy", { kind: "deploy", arg: null }],
  ["/deploy confirm", { kind: "deploy", arg: "confirm" }],
];

describe("parse", async () => {
  test("discard accepts an optional first-line reason", async () => {
    expect(parse("/discard")).toEqual({ kind: "discard", arg: null });
    expect(parse("/discard   ")).toEqual({ kind: "discard", arg: null });
    expect(parse("/discard already covered by #12\nignored")).toEqual({
      kind: "discard",
      arg: "already covered by #12",
    });
  });
  for (const [body, want] of exact) {
    test(body, () => expect(parse(body)).toEqual(want));
  }

  test("crlf and trailing spaces", async () => {
    expect(parse("/approve r-1 \r\nok")).toEqual({ kind: "approve", arg: "r-1" });
    expect(parse("/stop\r\n")).toEqual({ kind: "stop", arg: null });
    expect(parse("/fix\nthis note is the text")).toEqual({ kind: "fix", arg: "this note is the text" });
  });

  for (const body of [
    "please /stop",
    " /stop",
    "hi\n/stop",
    "> /stop",
    "`/stop`",
    "```\n/stop\n```",
    "",
    "/unknown",
    "/Stop",
    "/stopnow",
  ]) {
    test(`not a command: ${JSON.stringify(body)}`, async () => expect(parse(body)).toBeNull());
  }

  test("revise multiline feedback", async () => {
    expect(parse("/revise first\r\nsecond\nthird")).toEqual({ kind: "revise", arg: "first\nsecond\nthird" });
    expect(parse("/revise\nonly body")).toEqual({ kind: "revise", arg: "only body" });
    expect(parse("/revise")).toBeNull();
    expect(parse(`/revise ${"x".repeat(20_000)}`)).toBeNull();
  });

  for (const body of [
    "/restart",
    "/restart deploy",
    "/approve",
    "/approve a b",
    "/start two words",
    "/retry please",
    "/stop it",
  ]) {
    test(`bad argument: ${body}`, async () => expect(parse(body)).toBeNull());
  }
});

test("revise allow-path is its own kind", async () => {
  expect(parse("/revise allow-path src/**")).toEqual({ kind: "allow-path", arg: "src/**" });
  expect(parse("/revise allow-path")).toEqual({ kind: "revise", arg: "allow-path" });
  expect(parse("/revise allow-path two words")).toBeNull();
});

test("/review takes no argument", async () => {
  expect(parse("/review now")).toBeNull();
  expect(validate({ kind: "review", arg: "now" })).toBe("review takes no argument");
});

describe("validate", async () => {
  test("discard reason is one line and at most 500 UTF-8 bytes", async () => {
    expect(validate({ kind: "discard", arg: "a\nb" })).not.toBeNull();
    expect(validate({ kind: "discard", arg: "x".repeat(501) })).not.toBeNull();
    expect(validate({ kind: "discard", arg: "é".repeat(251) })).not.toBeNull();
    expect(validate({ kind: "discard", arg: "x".repeat(500) })).toBeNull();
  });
  test("a command of the catalog with its argument is well formed", async () => {
    for (const command of [
      { kind: "start", arg: null },
      { kind: "start", arg: "fast" },
      { kind: "approve", arg: "r-1" },
      { kind: "revise", arg: "do it" },
      { kind: "allow-path", arg: "src/**" },
      { kind: "restart", arg: "plan" },
      { kind: "fix", arg: null },
      { kind: "review", arg: null },
      { kind: "deploy", arg: "confirm" },
      { kind: "deploy-confirm", arg: null },
    ] satisfies Command[])
      expect(validate(command)).toBeNull();
  });

  test("validate refuses revise above 16 KiB with the comment's rule", async () => {
    const text = "x".repeat(20_000);
    expect(validate({ kind: "revise", arg: text })).toBe("revise feedback is over 16 KiB");
    expect(parse(`/revise ${text}`)).toBeNull();
  });

  test("missing or wrong arguments are named", async () => {
    expect(validate({ kind: "approve", arg: null })).toBe("approve needs a selection id");
    expect(validate({ kind: "start", arg: "two words" })).toBe("start takes at most one workflow name");
    expect(validate({ kind: "restart", arg: "deploy" })).toBe("restart needs spec, plan or build");
    expect(validate({ kind: "allow-path", arg: null })).toBe("allow-path needs a glob without spaces");
    expect(validate({ kind: "revise", arg: null })).toBe("revise needs the feedback");
  });

  test("parse and validate agree: whatever parse returns is valid", async () => {
    for (const body of [
      "/start",
      "/start fast",
      "/approve a",
      "/revise x",
      "/restart spec",
      "/review",
      "/deploy confirm",
    ]) {
      const command = parse(body);
      expect(command).not.toBeNull();
      expect(validate(command as Command)).toBeNull();
    }
  });
});

const operators = new Set(["Alice"]);
const comment = (author = "alice", bot = false, updated = 1) => ({
  id: 1,
  author,
  author_is_bot: bot,
  body: "/stop",
  created_at: 1,
  updated_at: updated,
});
const ok = (value = comment(), permission = "write") =>
  authorize(value, { operators, permission, bot_login: "patrol[bot]" });

describe("authorize", async () => {
  test("operator case insensitive", async () => {
    expect(ok()).toBe(true);
    expect(ok(comment("ALICE"))).toBe(true);
  });

  test("rejects bot, self, edited and non-operator", async () => {
    expect(ok(comment("alice", true))).toBe(false);
    expect(ok(comment("alice", false, 2))).toBe(false);
    expect(ok(comment("mallory"))).toBe(false);
    expect(
      authorize(comment("patrol[bot]"), {
        operators: new Set(["patrol[bot]"]),
        permission: "admin",
        bot_login: "patrol[bot]",
      }),
    ).toBe(false);
  });

  for (const [permission, want] of [
    ["admin", true],
    ["maintain", true],
    ["write", true],
    ["triage", false],
    ["read", false],
    ["none", false],
    ["", false],
  ] as const) {
    test(`permission ${permission || "empty"}`, async () => expect(ok(comment(), permission)).toBe(want));
  }
});
