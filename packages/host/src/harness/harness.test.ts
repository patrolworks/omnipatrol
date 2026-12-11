import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Event,
  HARNESSES,
  openHarness,
  PROMPT,
  QUOTA_MAX_WAIT_SECONDS,
  QUOTA_MIN_WAIT_SECONDS,
  quotaFromText,
} from "./index.ts";
import type { Isolation } from "./types.ts";

const FIX = join(import.meta.dir, "fixtures");
const WANT = '{"ok": true, "head": "fa83b1b3261b6d1b2c18dde7071f7cc0e5804a2d"}';
const MODELS: Record<string, string> = {
  agy: "gemini-4-neon-medium",
  claude: "claude-opus-5-5",
  codex: "gpt-6.2-sol",
  opencode: "opencode-go/deepseek-v4.1-flash",
  grok: "grok-4.7",
  pi: "kimi-k3.1-pro",
};
const BYPASS = [
  "--dangerously-skip-permissions",
  "bypassPermissions",
  "--yolo",
  "--dangerously-bypass-approvals-and-sandbox",
  "--auto",
  "--approve-for-me",
];
const NAMES = Object.keys(HARNESSES).sort();
const NOW = 1795600000;

function events(name: string): Event[] {
  return readFileSync(join(FIX, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Event);
}

test("final text from a real turn", async () => {
  for (const name of NAMES) {
    expect((HARNESSES[name]?.finalText(events(name)) ?? "").trim()).toBe(WANT);
  }
});

test("usage from a real turn", async () => {
  for (const name of NAMES) {
    const usage = HARNESSES[name]?.usage(events(name), MODELS[name] ?? "");
    expect(usage?.model).toBe(MODELS[name]);
    expect((usage?.input_tokens ?? 0) > 0).toBe(true);
    expect((usage?.output_tokens ?? 0) > 0).toBe(true);
  }
});

/** model-free view of a usage: input, output, cache read, cache write, reasoning, finish reasons. */
function counts(name: string, rows: Event[]) {
  const usage = HARNESSES[name]?.usage(rows, MODELS[name] ?? "");
  return [
    usage?.input_tokens,
    usage?.output_tokens,
    usage?.cache_read_input_tokens,
    usage?.cache_write_input_tokens,
    usage?.reasoning_output_tokens,
    usage?.finish_reasons,
  ];
}

test("the detail of a real turn: input includes cache, output includes reasoning", async () => {
  expect(counts("claude", events("claude"))).toEqual([38296, 130, 32263, 6029, 0, ["end_turn"]]);
  expect(counts("codex", events("codex"))).toEqual([32427, 91, 29696, 0, 0, []]);
  expect(counts("opencode", events("opencode"))).toEqual([5064, 42, 1792, 0, 0, ["tool-calls"]]);
  expect(counts("grok", events("grok"))).toEqual([41975, 120, 29696, 0, 0, ["end_turn"]]);
  expect(counts("pi", events("pi"))).toEqual([2776, 130, 0, 0, 0, ["stop"]]);
  // Documented agy envelope: cache is already inside input_tokens, thinking inside output_tokens.
  expect(counts("agy", events("agy"))).toEqual([10418, 589, 8113, 0, 551, ["stop"]]);
});

test("separate cache and reasoning are added to the totals, included ones are not", async () => {
  const claude = {
    type: "result",
    stop_reason: "max_tokens",
    usage: {
      input_tokens: 1,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 100,
      output_tokens: 50,
      output_tokens_details: { thinking_tokens: 20 },
    },
  };
  expect(counts("claude", [claude])).toEqual([111, 50, 10, 100, 20, ["max_tokens"]]);

  const codex = {
    type: "turn.completed",
    usage: {
      input_tokens: 100,
      cached_input_tokens: 40,
      cache_write_input_tokens: 5,
      output_tokens: 30,
      reasoning_output_tokens: 8,
    },
  };
  expect(counts("codex", [codex, codex])).toEqual([200, 60, 80, 10, 16, []]);

  const opencode = (reason: string) => ({
    type: "step_finish",
    part: { reason, tokens: { input: 7, output: 3, reasoning: 4, cache: { read: 20, write: 5 } } },
  });
  expect(counts("opencode", [opencode("tool-calls"), opencode("stop")])).toEqual([64, 14, 40, 10, 8, ["stop"]]);

  const grok = {
    type: "result",
    stop_reason: "max_tokens",
    usage: {
      input_tokens: 1,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 100,
      output_tokens: 50,
      output_tokens_details: { thinking_tokens: 20 },
    },
  };
  expect(counts("grok", [grok])).toEqual([111, 50, 10, 100, 20, ["max_tokens"]]);

  const pi = {
    type: "turn_end",
    message: { stopReason: "length", usage: { input: 7, output: 30, cacheRead: 20, cacheWrite: 5, reasoning: 4 } },
  };
  expect(counts("pi", [pi])).toEqual([32, 30, 20, 5, 4, ["length"]]);

  const agy = {
    event: "result",
    result: {
      status: "SUCCESS",
      finished_reason: "length",
      usage: { input_tokens: 100, output_tokens: 30, thinking_tokens: 8, cache_read_tokens: 40 },
    },
  };
  expect(counts("agy", [agy])).toEqual([100, 30, 40, 0, 8, ["length"]]);
});

/** The stored form of the events: no deltas, one receipt second per line. */
function timed(name: string, rows: Event[]) {
  return rows
    .map((payload, index) => ({
      seq: index,
      kind: HARNESSES[name]?.kind(payload) ?? "other",
      payload,
      received_at: 1000 + index,
    }))
    .filter((event) => event.kind !== "delta");
}

function calls(name: string, rows: Event[]) {
  return HARNESSES[name]?.toolCalls(timed(name, rows)) ?? [];
}

test("tool calls of a real turn, timed by the harness when it says so", async () => {
  const claude = Date.parse("2026-11-26T01:42:21.434Z") / 1000;
  expect(calls("claude", events("claude"))).toEqual([
    {
      name: "Bash",
      call_id: "toolu_01K2bSDFdi3AkDDkimCChAKp",
      type: "function",
      start: claude,
      end: Date.parse("2026-11-26T01:42:21.500Z") / 1000,
      error: null,
    },
  ]);
  expect(calls("codex", events("codex"))).toEqual([
    { name: "shell", call_id: "item_2", type: "function", start: 1008, end: 1009, error: null },
  ]);
  expect(calls("opencode", events("opencode"))).toEqual([
    {
      name: "shell",
      call_id: "call_aa2a2cf995384e7992094cb9",
      type: "function",
      start: 1795657423.424,
      end: 1795657423.606,
      error: null,
    },
  ]);
  expect(calls("grok", events("grok"))).toEqual([
    {
      name: "run_terminal_command",
      call_id: "call-c1bdbc41-073e-4725-8200-beba6fd92d7b-0",
      type: "function",
      start: 1001,
      end: 1002,
      error: null,
    },
  ]);
  expect(calls("pi", events("pi"))).toEqual([
    { name: "bash", call_id: "call_fx21ozzx", type: "function", start: 1026 - 0.009, end: 1026, error: null },
  ]);
  expect(calls("agy", events("agy"))).toEqual([
    { name: "run_command", call_id: "4", type: "function", start: 1002, end: 1003, error: null },
  ]);
});

test("a failed tool and a tool without an end are marked, never with content", async () => {
  const claude = [
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "mcp__github__get", input: { secret: "x" } },
          { type: "tool_use", id: "t2", name: "Read" },
        ],
      },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "boom" }] },
    },
    { type: "result", result: "done" },
  ];
  expect(calls("claude", claude)).toEqual([
    { name: "mcp__github__get", call_id: "t1", type: "extension", start: 1000, end: 1001, error: "tool_error" },
    { name: "Read", call_id: "t2", type: "function", start: 1000, end: 1001, error: "unfinished" },
  ]);

  const codex = [
    { type: "item.started", item: { id: "i1", type: "command_execution" } },
    { type: "item.completed", item: { id: "i1", type: "command_execution", status: "failed", exit_code: 2 } },
    { type: "item.completed", item: { id: "i2", type: "file_change", status: "completed" } },
    { type: "item.started", item: { id: "i3", type: "mcp_tool_call", tool: "search" } },
    { type: "item.completed", item: { id: "i4", type: "agent_message", text: "x" } },
  ];
  expect(calls("codex", codex).map((call) => [call.name, call.type, call.start, call.end, call.error])).toEqual([
    ["shell", "function", 1000, 1001, "tool_error"],
    ["file_change", "function", 1002, 1002, null],
    ["search", "extension", 1003, 1004, "unfinished"],
  ]);

  const opencode = [{ type: "tool_use", part: { tool: "edit", callID: "c1", state: { status: "error" } } }];
  expect(calls("opencode", opencode)).toEqual([
    { name: "edit", call_id: "c1", type: "function", start: 1000, end: 1000, error: "tool_error" },
  ]);

  const pi = [
    { type: "tool_execution_start", toolCallId: "p1", toolName: "bash" },
    { type: "tool_execution_end", toolCallId: "p1", toolName: "bash", isError: true },
    { type: "tool_execution_start", toolCallId: "p2", toolName: "read" },
  ];
  expect(calls("pi", pi).map((call) => [call.start, call.end, call.error])).toEqual([
    [1000, 1001, "tool_error"],
    [1002, 1002, "unfinished"],
  ]);

  const agy = [
    {
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "secret-command" } },
      },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", output: "secret-output", error: { type: "failed", message: "boom" } },
      },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 3,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "view_file",
      },
    },
  ];
  const agyCalls = calls("agy", agy);
  expect(agyCalls.map((call) => [call.name, call.call_id, call.start, call.end, call.error])).toEqual([
    ["run_command", "2", 1000, 1001, "tool_error"],
    ["view_file", "3", 1002, 1002, "unfinished"],
  ]);
  expect(JSON.stringify(agyCalls)).not.toContain("secret-command");
  expect(JSON.stringify(agyCalls)).not.toContain("secret-output");
});

test("argv has no bypass and puts the prompt on the command", async () => {
  for (const name of NAMES) {
    const argv = HARNESSES[name]?.argv(MODELS[name] ?? "", "high") ?? [];
    expect(argv.some((arg) => BYPASS.includes(arg))).toBe(false);
    expect(argv).toContain(PROMPT);
    expect(argv.join(" ")).toContain(MODELS[name] ?? "");
  }
});

test("claude prompt precedes variadic tools", async () => {
  const argv = HARNESSES.claude?.argv("claude-opus-5-5", "high") ?? [];
  expect(argv.indexOf(PROMPT)).toBeLessThan(argv.indexOf("--allowedTools"));
  expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
});

test("agy keeps the prompt ahead of flags and denies publish commands", async () => {
  const argv = HARNESSES.agy?.argv("gemini-4-neon-medium", "high") ?? [];
  expect(argv.indexOf(PROMPT)).toBeLessThan(argv.indexOf("--add-dir"));
  expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
  expect(argv[argv.indexOf("--mode") + 1]).toBe("accept-edits");
  expect(argv).toContain("stream-json");
  expect(argv).not.toContain("--dangerously-skip-permissions");
  const raw = new TextDecoder().decode(
    HARNESSES.agy?.files("gemini-4-neon-medium")["/sandbox/.gemini/antigravity-cli/settings.json"] ?? new Uint8Array(),
  );
  const settings = JSON.parse(raw) as { toolPermission: string; permissions: { deny: string[] } };
  expect(settings.toolPermission).toBe("always-proceed");
  expect(settings.permissions.deny).toContain("command(git push)");
  expect(settings.permissions.deny).toContain("read_url(*)");
  expect(raw).not.toContain("refresh_token");
});

test("grok allows only the working tools and keeps the prompt ahead of them", async () => {
  const argv = HARNESSES.grok?.argv("grok-4.7", "high") ?? [];
  expect(argv.indexOf(PROMPT)).toBeLessThan(argv.indexOf("--allow"));
  expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
  expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  expect(argv).toContain("streaming-messages-json");
  expect(argv.filter((arg) => arg === "--allow").length).toBe(6);
  expect(HARNESSES.grok?.usage(events("grok"), "grok-4.7").model).toBe("grok-4.7");
});

test("codex forbids publishing commands", async () => {
  const rules = new TextDecoder().decode(
    HARNESSES.codex?.files("gpt-6.2-sol")["/sandbox/.codex/rules/patrol.rules"] ?? new Uint8Array(),
  );
  for (const cmd of ['"git", "push"', '"gh"', '"curl"', '"wget"', '"ssh"']) expect(rules).toContain(cmd);
  expect(HARNESSES.codex?.argv("gpt-6.2-sol", null).join(" ")).toContain("danger-full-access");
});

test("opencode denies web and outside dirs", async () => {
  const raw = new TextDecoder().decode(
    HARNESSES.opencode?.files("opencode-go/deepseek-v4.1-flash")["/sandbox/.config/opencode/opencode.json"] ??
      new Uint8Array(),
  );
  const cfg = JSON.parse(raw) as { permission: Record<string, unknown> };
  expect(cfg.permission.webfetch).toBe("deny");
  expect(cfg.permission.external_directory).toEqual({ "*": "deny", "/sandbox/patrol/*": "allow" });
  expect(cfg.permission.bash).toBe("allow");
  expect(cfg.permission.edit).toBe("allow");
});

test("pi models file keeps the key as a reference", async () => {
  const raw = new TextDecoder().decode(
    HARNESSES.pi?.files("kimi-k3.1-pro")["/sandbox/.pi/agent/models.json"] ?? new Uint8Array(),
  );
  expect(raw).toContain('"$OLLAMA_API_KEY"');
  expect(raw).toContain("kimi-k3.1-pro");
});

test("pi deltas are not kept", async () => {
  const kinds = Object.fromEntries(events("pi").map((event) => [String(event.type), HARNESSES.pi?.kind(event)]));
  expect(kinds.message_update).toBe("delta");
  expect(kinds.agent_end).toBe("delta");
  expect(kinds.tool_execution_start).toBe("tool");
  expect(kinds.turn_end).toBe("message");
});

test("unknown event is other", async () => {
  for (const harness of Object.values(HARNESSES)) expect(harness.kind({ type: "something-new" })).toBe("other");
});

test("no final text without events", async () => {
  for (const harness of Object.values(HARNESSES)) expect(harness.finalText([])).toBeNull();
});

test("codex error text is the turn failure", async () => {
  const text = HARNESSES.codex?.errorText(events("codex-quota"));
  expect(text?.startsWith("You\u2019ve hit your usage limit")).toBe(true);
});

test("codex quota waits until the time it names", async () => {
  const quota = HARNESSES.codex?.quota(events("codex-quota"), NOW);
  expect(quota?.until).toBe(Math.floor(new Date(2026, 10, 27, 5, 1).getTime() / 1000));
  expect(quota?.reason).toContain("usage limit");
});

test("a successful turn has no error and no quota", async () => {
  for (const name of NAMES) {
    expect(HARNESSES[name]?.errorText(events(name)) ?? null).toBeNull();
    expect(HARNESSES[name]?.quota(events(name), NOW) ?? null).toBeNull();
  }
});

test("claude rejected rate limit is quota until reset", async () => {
  const rows: Event[] = [
    {
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: NOW + 900, rateLimitType: "five_hour" },
    },
    { type: "result", is_error: true, result: "Claude AI usage limit reached" },
  ];
  const quota = HARNESSES.claude?.quota(rows, NOW);
  expect(quota?.until).toBe(NOW + 900);
  expect(quota?.reason).toContain("five_hour");
  expect(HARNESSES.claude?.errorText(rows)).toBe("Claude AI usage limit reached");
});

test("claude warning is not quota", async () => {
  const rows: Event[] = [
    { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: NOW + 900 } },
  ];
  expect(HARNESSES.claude?.quota(rows, NOW) ?? null).toBeNull();
});

test("opencode error event text", async () => {
  const rows: Event[] = [
    { type: "error", error: { name: "APIError", data: { message: "429 Too Many Requests: quota exceeded" } } },
  ];
  expect(HARNESSES.opencode?.errorText(rows)).toBe("429 Too Many Requests: quota exceeded");
  expect(HARNESSES.opencode?.quota(rows, NOW)?.until).toBe(NOW + 3600);
});

test("agy quota waits for the reset duration it names", async () => {
  const text =
    "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 110h59m18s.";
  const rows: Event[] = [{ event: "result", result: { status: "ERROR", response: "", error: text } }];
  expect(HARNESSES.agy?.errorText(rows)).toBe(text);
  expect(HARNESSES.agy?.quota(rows, NOW)?.until).toBe(NOW + 110 * 3600 + 59 * 60 + 18);
  expect(quotaFromText("quota resets in 2h", NOW)?.until).toBe(NOW + 7200);
  expect(quotaFromText("quota resets in 5m30s", NOW)?.until).toBe(NOW + 330);
});

test("grok error text is quota when the result says so", async () => {
  const rows: Event[] = [
    { type: "result", is_error: true, subtype: "error_during_execution", result: "429 rate limit" },
  ];
  expect(HARNESSES.grok?.errorText(rows)).toBe("429 rate limit");
  expect(HARNESSES.grok?.quota(rows, NOW)?.until).toBe(NOW + 3600);
});

test("pi error turn text", async () => {
  const rows: Event[] = [
    {
      type: "turn_end",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: "500 upstream failed" },
    },
  ];
  expect(HARNESSES.pi?.errorText(rows)).toBe("500 upstream failed");
  expect(HARNESSES.pi?.quota(rows, NOW) ?? null).toBeNull();
});

test("quota time in the past still waits a little", async () => {
  const quota = quotaFromText("usage limit, try again at Jan 1st, 2020 5:01 AM.", NOW);
  expect(quota?.until).toBe(NOW + QUOTA_MIN_WAIT_SECONDS);
});

test("claude reset in milliseconds is capped", async () => {
  const rows: Event[] = [
    { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: (NOW + 900) * 1000 } },
  ];
  expect(HARNESSES.claude?.quota(rows, NOW)?.until).toBe(NOW + QUOTA_MAX_WAIT_SECONDS);
});

test("disabled harness does not build an argv", async () => {
  expect(() => openHarness(null).argv("m", null)).toThrow(/disabled/);
  expect(() => openHarness("disabled").files("m")).toThrow(/disabled/);
});

test("opencode may use the task directory outside its work tree, and nothing else outside", async () => {
  const files = HARNESSES.opencode?.files("opencode-go/deepseek-v4.1-flash") ?? {};
  const config = JSON.parse(new TextDecoder().decode(files["/sandbox/.config/opencode/opencode.json"])) as {
    permission: { external_directory: Record<string, string> };
  };
  // The last matching pattern wins, so the broad deny comes first.
  expect(Object.entries(config.permission.external_directory)).toEqual([
    ["*", "deny"],
    ["/sandbox/patrol/*", "allow"],
  ]);
});

/** The argv of every adapter, and what each declares about discovery. A flag here is one of the installed CLI's `--help`. */
const ARGV: Record<string, { isolation: Isolation; argv: string[] }> = {
  claude: {
    isolation: { projectInstructions: "possible", projectSkills: "off" },
    argv: [
      "claude",
      "-p",
      PROMPT,
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "m",
      "--no-session-persistence",
      "--effort",
      "high",
      "--setting-sources",
      "user",
      "--disable-slash-commands",
      "--disallowedTools",
      "WebFetch,WebSearch",
      "--allowedTools",
      "Bash,Read,Edit,Write,Glob,Grep",
    ],
  },
  codex: {
    isolation: { projectInstructions: "possible", projectSkills: "possible" },
    argv: [
      "codex",
      "exec",
      "--json",
      "-s",
      "danger-full-access",
      "--ephemeral",
      "--disable",
      "plugins",
      "--disable",
      "hooks",
      "-m",
      "m",
      "-c",
      "model_reasoning_effort=high",
      PROMPT,
    ],
  },
  opencode: {
    isolation: { projectInstructions: "possible", projectSkills: "possible" },
    argv: ["opencode", "run", "--format", "json", "-m", "m#high", PROMPT],
  },
  pi: {
    isolation: { projectInstructions: "off", projectSkills: "off" },
    argv: [
      "pi",
      "-p",
      "--mode",
      "json",
      "--provider",
      "ollama",
      "--model",
      "m:high",
      "--no-session",
      "--no-context-files",
      "--no-skills",
      "--no-extensions",
      "--no-prompt-templates",
      PROMPT,
    ],
  },
  agy: {
    isolation: { projectInstructions: "possible", projectSkills: "off" },
    argv: [
      "agy",
      "-p",
      PROMPT,
      "--output-format",
      "stream-json",
      "--model",
      "m",
      "--mode",
      "accept-edits",
      "--add-dir",
      "/sandbox/patrol",
      "--disable-slash-commands",
      "--effort",
      "high",
    ],
  },
};

test("each adapter declares its isolation and passes the flags it declares", async () => {
  for (const [name, expected] of Object.entries(ARGV)) {
    const harness = HARNESSES[name];
    expect(harness?.isolation).toEqual(expected.isolation);
    expect(harness?.argv("m", "high")).toEqual(expected.argv);
  }
  expect(HARNESSES.grok?.isolation).toEqual({ projectInstructions: "possible", projectSkills: "possible" });
  expect(HARNESSES.grok?.argv("m", "high").some((arg) => /no-skills|no-context|setting-sources/.test(arg))).toBe(false);
  // Where a harness says `off`, the argv carries a switch; where it says `possible`, it carries none that claims more.
  for (const [name, harness] of Object.entries(HARNESSES)) {
    const joined = harness.argv("m", "high").join(" ");
    if (harness.isolation.projectSkills === "off") expect(joined).toMatch(/--disable-slash-commands|--no-skills/);
    if (harness.isolation.projectInstructions === "off") expect(joined).toContain("--no-context-files");
    expect(name).toBe(harness.name);
  }
});
