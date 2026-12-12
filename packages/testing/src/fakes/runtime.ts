/** In-memory sandboxes. A script answers one stage, or one stage and slot. */

import {
  type Event,
  emptyUsage,
  type Harness,
  IN_DIR,
  OUT_DIR,
  quotaFromText,
  RUN_DIR,
  RuntimeAmbiguous,
  RuntimeDown,
  RuntimeRejected,
  type TurnState,
  type Usage,
} from "@omnipatrol/host";
import { sha256Hex } from "@omnipatrol/kernel";
import { parse as parseYaml } from "yaml";

export const SPEC =
  "# Goal\nDo it.\n## Requirements\n- R1: it works\n## Out of scope\nnothing\n## Acceptance\nR1 passes\n";
export const PLAN = "### Task 1\nImplements R1, proven by a test.\n";
export const PATCH = new TextEncoder().encode(
  "diff --git a/src/x b/src/x\n--- a/src/x\n+++ b/src/x\n@@ -0,0 +1 @@\n+x\n",
);

export class Crash extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Crash";
  }
}

export type Step = {
  bad_metadata?: boolean;
  status?: string;
  scores?: Record<string, number>;
  findings?: { severity: string; category: string; summary: string; location?: string }[];
  exit_code?: number;
  timed_out?: boolean;
  polls?: number;
  final?: string | null;
  model?: string | null;
  wrong_head?: boolean;
  create?: "down" | "rejected" | "ambiguous" | null;
  provisioning?: number;
  observed?: string | null;
  outputs?: Record<string, Uint8Array> | null;
  tokens?: number;
  seconds?: number;
  prerequisite?: string;
  text?: string | null;
  error?: string | null;
  create_delay?: number;
  checkout_delay?: number;
  checkout_down?: boolean;
  /** What the agent reports in `skills_used`. */
  skills?: string[];
};

export function step(partial: Step = {}): Step {
  return {
    findings: [],
    exit_code: 0,
    timed_out: false,
    polls: 0,
    final: null,
    model: null,
    wrong_head: false,
    create: null,
    provisioning: 0,
    observed: null,
    outputs: null,
    tokens: 100,
    seconds: 60,
    prerequisite: "the issue is missing information",
    text: null,
    error: null,
    create_delay: 0,
    checkout_delay: 0,
    checkout_down: false,
    ...partial,
  };
}

type Sandbox = {
  name: string;
  labels: Record<string, string>;
  providers: string[];
  image?: string | undefined;
  policy?: string | undefined;
  step: Step;
  files: Map<string, Uint8Array>;
  turns: Map<string, { polls: number; stopped: boolean }>;
  head: string | null;
  deleted: boolean;
  provisioning: number;
};

export class FakeHarness implements Harness {
  readonly providers = ["patrol-fake"] as const;
  readonly isolation = { projectInstructions: "possible", projectSkills: "possible" } as const;
  constructor(readonly name: string) {}
  argv(model: string, effort: string | null): string[] {
    return ["fake", model, effort ?? ""];
  }
  files(): Record<string, Uint8Array> {
    return { [`/sandbox/.${this.name}/config`]: new TextEncoder().encode("x") };
  }
  kind(event: Event): "message" | "tool" | "usage" | "final" | "error" | "delta" | "other" {
    const type = event.type;
    if (type === "msg") return "message";
    if (type === "final" || type === "usage" || type === "delta") return type;
    return "other";
  }
  finalText(events: readonly Event[]): string | null {
    const finals = events.filter((event) => event.type === "final").map((event) => String(event.text ?? ""));
    return finals.at(-1) ?? null;
  }
  usage(events: readonly Event[], _requested: string): Usage {
    const found = events.filter((event) => event.type === "usage");
    const last = found.at(-1);
    return last
      ? {
          model: String(last.model ?? ""),
          input_tokens: Number(last.in ?? 0),
          output_tokens: Number(last.out ?? 0),
          cache_read_input_tokens: 0,
          cache_write_input_tokens: 0,
          cache_write_1h_input_tokens: 0,
          reasoning_output_tokens: 0,
          finish_reasons: ["stop"],
          cost_usd: null,
        }
      : emptyUsage();
  }
  toolCalls(): never[] {
    return [];
  }
  errorText(events: readonly Event[]): string | null {
    const errors = events.filter((event) => event.type === "error").map((event) => String(event.message ?? ""));
    return errors.at(-1) ?? null;
  }
  quota(events: readonly Event[], now: number) {
    return quotaFromText(this.errorText(events), now);
  }
}

export const FAKE_HARNESSES: Record<string, FakeHarness> = {
  agy: new FakeHarness("agy"),
  claude: new FakeHarness("claude"),
  codex: new FakeHarness("codex"),
  grok: new FakeHarness("grok"),
  opencode: new FakeHarness("opencode"),
  pi: new FakeHarness("pi"),
};

export function envelopeOf(task: Uint8Array): Record<string, unknown> {
  const text = new TextDecoder().decode(task);
  const match = /## Task envelope\n\n```json\n([\s\S]*?)\n```/.exec(text);
  if (!match?.[1]) throw new Error("task.md has no envelope");
  return JSON.parse(match[1]) as Record<string, unknown>;
}

export class FakeRuntime {
  readonly enabled = true;
  readonly boxes = new Map<string, Sandbox>();
  readonly created: Sandbox[] = [];
  readonly started: [string, Record<string, unknown>][] = [];
  stop_ok = true;
  down = false;
  crash_after = new Set<string>();
  private readonly script: Map<string, Step[]>;

  constructor(script: Record<string, Step[]> = {}) {
    this.script = new Map(Object.entries(script).map(([key, steps]) => [key, [...steps]]));
  }

  setScript(key: string, steps: Step[]): void {
    this.script.set(key, steps);
  }

  private crash(op: string): void {
    if (!this.crash_after.has(op)) return;
    this.crash_after.delete(op);
    throw new Crash(op);
  }

  private nextStep(stage: string, slot: string): Step {
    for (const key of [`${stage}:${slot}`, stage]) {
      const queue = this.script.get(key);
      const next = queue?.shift();
      if (next) return next;
    }
    return step();
  }

  stages(): string[] {
    return this.started.map(([, env]) => String(env.stage));
  }

  turnsOf(stage: string, slot?: string): [Sandbox, Record<string, unknown>][] {
    return this.started
      .filter(([, env]) => env.stage === stage && (slot == null || env.candidate === slot))
      .map(([name, env]) => [mustSandbox(this.boxes.get(name)), env]);
  }

  given(stage: string, n = 0, slot?: string): Record<string, Uint8Array> {
    const [sandbox] = this.turnsOf(stage, slot)[n] ?? [];
    if (!sandbox) throw new Error(`no turn for ${stage}`);
    const out: Record<string, Uint8Array> = {};
    for (const [path, data] of sandbox.files) {
      if (path.startsWith(`${IN_DIR}/`)) out[path.slice(IN_DIR.length + 1)] = data;
    }
    return out;
  }

  async version(): Promise<string> {
    return "0.1.9";
  }

  async providers(): Promise<string[]> {
    return ["patrol-fake", "patrol-github"];
  }

  async create(spec: {
    name: string;
    providers: readonly string[];
    labels?: Readonly<Record<string, string>>;
    image?: string;
    policy?: string;
  }): Promise<void> {
    if (this.down) throw new RuntimeDown("gateway down");
    const existing = this.boxes.get(spec.name);
    if (existing && !existing.deleted) return;
    const labels = { ...(spec.labels ?? {}) };
    const next = this.nextStep(labels["patrol.stage"] ?? "probe", labels["patrol.slot"] ?? "A");
    if ((next.create_delay ?? 0) > 0) await sleep(next.create_delay ?? 0);
    if (next.create === "down") throw new RuntimeDown("gateway unavailable");
    if (next.create === "rejected") throw new RuntimeRejected("bad sandbox");
    const sandbox: Sandbox = {
      name: spec.name,
      labels,
      providers: [...spec.providers],
      image: spec.image,
      policy: spec.policy,
      step: next,
      files: new Map(),
      turns: new Map(),
      head: null,
      deleted: false,
      provisioning: next.provisioning ?? 0,
    };
    this.boxes.set(spec.name, sandbox);
    this.created.push(sandbox);
    if (next.create === "ambiguous") {
      next.create = null;
      throw new RuntimeAmbiguous("create timed out");
    }
    this.crash("create");
  }

  async status(name: string): Promise<"missing" | "provisioning" | "ready" | "failed"> {
    if (this.down) throw new RuntimeDown("gateway down");
    const sandbox = this.boxes.get(name);
    if (!sandbox || sandbox.deleted) return "missing";
    if (sandbox.provisioning > 0) {
      sandbox.provisioning -= 1;
      return "provisioning";
    }
    return "ready";
  }

  /** A repository with no hosting service reaches the sandbox as a bundle; the fake has nothing to unpack. */
  async checkoutBundle(name: string, sha: string, _bundle: Uint8Array): Promise<string> {
    return this.checkout(name, "", sha);
  }

  async checkout(name: string, _repo: string, sha: string): Promise<string> {
    const sandbox = this.sandbox(name);
    if ((sandbox.step.checkout_delay ?? 0) > 0) await sleep(sandbox.step.checkout_delay ?? 0);
    if (sandbox.step.checkout_down) {
      sandbox.step.checkout_down = false;
      throw new RuntimeDown("gateway dropped the exec");
    }
    sandbox.head = sandbox.step.wrong_head ? "f".repeat(40) : sha;
    return sandbox.head;
  }

  async putFile(name: string, path: string, data: Uint8Array): Promise<void> {
    this.sandbox(name).files.set(path, data);
    this.crash("put_file");
  }

  async getFile(name: string, path: string, maxBytes: number): Promise<Uint8Array> {
    const sandbox = this.sandbox(name);
    const data = sandbox.files.get(path);
    if (!data) throw new RuntimeRejected(`${path} does not exist`);
    if (data.byteLength > maxBytes) throw new RuntimeRejected("too large");
    return data;
  }

  async fileDigest(name: string, path: string): Promise<[number, string] | null> {
    const data = this.sandbox(name).files.get(path);
    return data ? [data.byteLength, sha256Hex(data)] : null;
  }

  async startTurn(name: string, turnId: string, argv: readonly string[], _deadlineS: number): Promise<void> {
    const sandbox = this.sandbox(name);
    if (sandbox.turns.has(turnId)) return;
    const env = envelopeOf(mustBytes(sandbox.files.get(`${IN_DIR}/task.md`)));
    this.started.push([name, env]);
    const current = sandbox.step;
    const final = current.final != null ? current.final : JSON.stringify(this.result(sandbox, env, current));
    const model = current.model || argv[1] || "";
    const tokens = current.tokens ?? 100;
    const events: Record<string, unknown>[] = [
      { type: "msg", text: "working" },
      { type: "delta", d: "x" },
      { type: "final", text: final },
      { type: "usage", model, in: Math.floor(tokens / 2), out: tokens - Math.floor(tokens / 2) },
    ];
    if (current.error) events.push({ type: "error", message: current.error });
    sandbox.files.set(
      `${RUN_DIR}/${turnId}/events.jsonl`,
      encode(`${events.map((event) => pyDump(event)).join("\n")}\n`),
    );
    sandbox.files.set(`${RUN_DIR}/${turnId}/stderr.log`, encode("fake stderr\n"));
    sandbox.turns.set(turnId, { polls: current.polls ?? 0, stopped: false });
    this.crash("start_turn");
  }

  async turnState(name: string, turnId: string): Promise<TurnState> {
    const sandbox = this.sandbox(name);
    const turn = sandbox.turns.get(turnId);
    if (!turn) return { state: "missing", exit_code: null, timed_out: false, started: null, ended: null };
    if (turn.polls > 0 && !turn.stopped) {
      turn.polls -= 1;
      return { state: "running", exit_code: null, timed_out: false, started: 0, ended: null };
    }
    return {
      state: "exited",
      exit_code: turn.stopped ? 137 : (sandbox.step.exit_code ?? 0),
      timed_out: sandbox.step.timed_out ?? false,
      started: 0,
      ended: sandbox.step.seconds ?? 60,
    };
  }

  follow(): AsyncIterable<Uint8Array> {
    throw new Error("tests use a non-live reader");
  }

  async stopTurn(name: string, turnId: string): Promise<boolean> {
    const sandbox = this.boxes.get(name);
    const turn = sandbox?.turns.get(turnId);
    if (turn) turn.stopped = true;
    return this.stop_ok;
  }

  async delete(name: string): Promise<void> {
    const sandbox = this.boxes.get(name);
    if (sandbox) sandbox.deleted = true;
    this.crash("delete");
  }

  async sandboxesList(): Promise<[string, Record<string, string>][]> {
    return [...this.boxes.entries()]
      .filter(([, sandbox]) => !sandbox.deleted)
      .map(([name, sandbox]) => [name, sandbox.labels]);
  }

  sandboxes(): Promise<[string, Record<string, string>][]> {
    return this.sandboxesList();
  }

  private result(sandbox: Sandbox, env: Record<string, unknown>, current: Step): Record<string, unknown> {
    const stage = String(env.stage);
    const review = stage.endsWith("-review");
    const base = {
      schema_version: 1,
      execution_id: current.bad_metadata ? "model-guessed-id" : env.execution_id,
      stage,
      summary: `${stage} done`,
      skills_used: current.skills ?? [],
      observed_head_sha: current.observed || sandbox.head,
      inputs: current.bad_metadata ? [{ kind: "issue", id: "guessed", sha256: "invalid" }] : env.inputs,
    };
    const status = current.status ?? (review ? "scored" : "succeeded");
    if (status === "blocked") {
      return {
        ...base,
        status: "blocked",
        prerequisite: current.prerequisite,
        ...(review ? { candidate: env.candidate, rubric_sha256: "0".repeat(64) } : {}),
      };
    }
    if (review) {
      const raw = mustBytes(sandbox.files.get(`${IN_DIR}/rubric.yaml`));
      const parsed = parseYaml(new TextDecoder().decode(raw)) as { categories: { id: string }[] };
      const cats = parsed.categories.map((category) => category.id);
      const scores = Object.fromEntries(cats.map((id) => [id, current.scores?.[id] ?? 4]));
      const findings = [...(current.findings ?? [])];
      for (const [id, score] of Object.entries(scores)) {
        if (score <= 3 && !findings.some((finding) => finding.category === id))
          findings.push({ severity: "minor", category: id, summary: "weak" });
      }
      return {
        ...base,
        status: "scored",
        candidate: env.candidate,
        rubric_sha256: sha256Hex(raw),
        categories: Object.fromEntries(
          Object.entries(scores).map(([id, score]) => [id, { score, evidence: "file:1" }]),
        ),
        findings,
      };
    }
    let outs = current.outputs;
    if (!outs) {
      const text = current.text;
      outs =
        stage === "spec"
          ? { "spec.md": encode(text ?? SPEC) }
          : stage === "plan"
            ? { "plan.md": encode(text ?? PLAN) }
            : {
                "changes.patch.txt": text != null ? encode(text) : PATCH,
                "build-report.md": encode("built and tested\n"),
              };
    }
    for (const [filename, data] of Object.entries(outs)) sandbox.files.set(`${OUT_DIR}/${filename}`, data);
    const kinds: Record<string, string> = {
      "spec.md": "spec",
      "plan.md": "plan",
      "changes.patch.txt": "patch",
      "build-report.md": "build-report",
    };
    const result: Record<string, unknown> = {
      ...base,
      status: "succeeded",
      outputs: Object.keys(outs).map((filename) => ({ kind: kinds[filename], filename })),
    };
    if (stage === "plan") result.scope = ["src/**", "tests/**"];
    return result;
  }

  private sandbox(name: string): Sandbox {
    if (this.down) throw new RuntimeDown("gateway down");
    const sandbox = this.boxes.get(name);
    if (!sandbox || sandbox.deleted) throw new RuntimeRejected(`sandbox ${name} not found`);
    return sandbox;
  }
}

function mustSandbox(sandbox: Sandbox | undefined): Sandbox {
  if (!sandbox) throw new Error("sandbox missing");
  return sandbox;
}

/** Compact JSON with `, ` and `: ` separators, the event line format the fixtures use. */
function pyDump(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => pyDump(item)).join(", ")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}: ${pyDump(item)}`)
      .join(", ")}}`;
  }
  return "null";
}

function mustBytes(data: Uint8Array | undefined): Uint8Array {
  if (!data) throw new Error("file missing");
  return data;
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}
