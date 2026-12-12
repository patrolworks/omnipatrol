/** AgentRuntime on the `openshell` CLI. Every call is argv, with no shell on the host. */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sha256Hex } from "@omnipatrol/kernel";
import {
  type AgentRuntime,
  RUN_DIR,
  RuntimeAmbiguous,
  RuntimeDown,
  RuntimeRejected,
  type SandboxPhase,
  type SandboxSpec,
  type TurnState,
  WORKDIR,
} from "../runtime/types.ts";
import { redact } from "../tracepatrol/redact.ts";

const APP_LABEL = ["patrol.app", "patrol"] as const;
const NAME = /^[a-z][a-z0-9-]{2,18}$/;
const TURN = /^[A-Za-z0-9._-]{1,64}$/;
const GONE = ["not found", "No such file"];
const CHECKOUT = `set -e
repo="$1"; sha="$2"
mkdir -p /sandbox/patrol/in /sandbox/patrol/out /sandbox/patrol/run
if [ ! -d ${WORKDIR}/.git ]; then git clone -q --no-tags "https://github.com/$repo" ${WORKDIR}; fi
cd ${WORKDIR}
test "$(git rev-parse HEAD)" = "$sha" || {
  git cat-file -e "$sha^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$sha"
  git checkout -q --detach "$sha"
}
git rev-parse HEAD`;

export class Completed {
  constructor(
    readonly code: number,
    readonly stdout: Uint8Array,
    readonly stderr: Uint8Array,
  ) {}

  get err(): string {
    const raw = this.stderr.length > 0 ? this.stderr : this.stdout;
    return redact(new TextDecoder().decode(raw).trim()).slice(-500);
  }
}

export type Runner = (argv: readonly string[], timeout: number) => Promise<Completed>;

export class TimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "TimeoutError";
  }
}

export async function runProcess(argv: readonly string[], timeout: number): Promise<Completed> {
  const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeout * 1000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).arrayBuffer(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (timedOut) throw new TimeoutError();
  return new Completed(code, new Uint8Array(stdout), new Uint8Array(stderr));
}

export class OpenShellRuntime implements AgentRuntime {
  readonly enabled = true;
  private readonly base: string[];
  private readonly run: Runner;

  constructor(
    private readonly image: string,
    private readonly policy: string,
    gateway: string | null = null,
    run: Runner = runProcess,
    binary = "openshell",
  ) {
    this.base = gateway ? [binary, "-g", gateway] : [binary];
    this.run = run;
  }

  async create(spec: SandboxSpec): Promise<void> {
    checkName(spec.name);
    if ((await this.status(spec.name)) !== "missing") return;
    const args = [
      "sandbox",
      "create",
      "--name",
      spec.name,
      "--from",
      spec.image ?? this.image,
      "--policy",
      spec.policy ?? this.policy,
      "--no-auto-providers",
      "--no-tty",
      "--detach",
      "--label",
      APP_LABEL.join("="),
    ];
    for (const [key, value] of sortedEntries(spec.labels ?? {})) args.push("--label", `${key}=${value}`);
    for (const provider of spec.providers) args.push("--provider", provider);
    for (const [key, value] of sortedEntries(spec.env ?? {})) args.push("--env", `${key}=${value}`);
    const result = await this.cli(args, 300, true);
    if (result.code !== 0 && !result.err.includes("already exists")) throw this.fail(`create ${spec.name}`, result);
  }

  async status(name: string): Promise<SandboxPhase> {
    const result = await this.cli(["sandbox", "get", name, "-o", "json"]);
    if (result.code !== 0) {
      if (result.err.includes("not found")) return "missing";
      throw this.fail(`get ${name}`, result);
    }
    const phase = String((JSON.parse(decode(result.stdout)) as { phase?: unknown }).phase ?? "");
    if (phase === "Ready") return "ready";
    return phase === "Failed" || phase === "Error" || phase === "Terminated" || phase === "Exited"
      ? "failed"
      : "provisioning";
  }

  async delete(name: string): Promise<void> {
    const result = await this.cli(["sandbox", "delete", name], 120);
    if (result.code !== 0 && !result.err.includes("not found")) throw this.fail(`delete ${name}`, result);
  }

  async sandboxes(): Promise<[string, Record<string, string>][]> {
    const result = await this.cli(["sandbox", "list", "-o", "json", "--selector", APP_LABEL.join("=")]);
    if (result.code !== 0) throw this.fail("list", result);
    const body = JSON.parse(decode(result.stdout)) as {
      sandboxes?: { name: string; labels?: Record<string, string> }[];
    };
    return (body.sandboxes ?? []).map((sandbox) => [sandbox.name, { ...(sandbox.labels ?? {}) }]);
  }

  async version(): Promise<string> {
    const result = await this.cli(["--version"]);
    if (result.code !== 0) throw this.fail("version", result);
    const parts = decode(result.stdout).trim().split(/\s+/);
    return parts.at(-1) ?? "";
  }

  async providers(): Promise<string[]> {
    const result = await this.cli(["provider", "list"]);
    if (result.code !== 0) throw this.fail("provider list", result);
    return decode(result.stdout)
      .split("\n")
      .slice(1)
      .filter((line) => line.trim() !== "")
      .map((line) => line.split(/\s+/)[0] ?? "")
      .filter((name) => name !== "");
  }

  async checkout(name: string, repo: string, sha: string): Promise<string> {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(sha)) {
      throw new RuntimeRejected("invalid repository or commit");
    }
    const result = await this.sh(name, CHECKOUT, [repo, sha], 600);
    if (result.code !== 0) throw this.fail(`checkout ${sha.slice(0, 12)}`, result);
    const lines = decode(result.stdout).trim().split("\n");
    return lines.at(-1) ?? "";
  }

  async checkoutBundle(name: string, sha: string, data: Uint8Array): Promise<string> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new RuntimeRejected("invalid commit");
    const bundle = "/sandbox/patrol/source.bundle";
    await this.putFile(name, bundle, data);
    const result = await this.sh(
      name,
      `set -e
      mkdir -p ${WORKDIR} /sandbox/patrol/out /sandbox/patrol/run
      cd ${WORKDIR}
      git init -q
      git fetch -q --no-tags "$1" refs/heads/patrol-snapshot
      test "$(git rev-parse FETCH_HEAD)" = "$2"
      git -c core.hooksPath=/dev/null checkout -q --detach "$2"
      rm -f "$1"
      git rev-parse HEAD`,
      [bundle, sha],
      600,
    );
    if (result.code !== 0) throw this.fail(`bundle checkout ${sha.slice(0, 12)}`, result);
    return decode(result.stdout).trim();
  }

  async putFile(name: string, path: string, data: Uint8Array): Promise<void> {
    checkPath(path);
    const made = await this.exec(name, ["mkdir", "-p", dirname(path)]);
    if (made.code !== 0) throw this.fail(`mkdir for ${path}`, made);
    const tmp = mkdtempSync(join(tmpdir(), "patrol-up-"));
    try {
      const local = join(tmp, "data");
      writeFileSync(local, data);
      const uploaded = await this.cli(["sandbox", "upload", "--no-git-ignore", name, local, path], 300);
      if (uploaded.code !== 0) throw this.fail(`upload ${path}`, uploaded);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    const digest = await this.fileDigest(name, path);
    const size = data.byteLength;
    if (!digest || digest[0] !== size || digest[1] !== sha256Hex(data))
      throw new RuntimeDown(`${path} did not arrive intact`);
  }

  async fileDigest(name: string, path: string): Promise<[number, string] | null> {
    checkPath(path);
    const result = await this.sh(name, 'test -f "$1" || exit 3; stat -c %s "$1"; sha256sum "$1"', [path]);
    if (result.code === 3) return null;
    if (result.code !== 0) throw this.fail(`digest ${path}`, result);
    const [size, digest] = decode(result.stdout).trim().split(/\s+/);
    if (!size || !digest) throw new RuntimeDown(`digest ${path}: empty`);
    return [Number(size), digest];
  }

  async getFile(name: string, path: string, maxBytes: number): Promise<Uint8Array> {
    const found = await this.fileDigest(name, path);
    if (found == null) throw new RuntimeRejected(`${path} does not exist`);
    if (found[0] > maxBytes) throw new RuntimeRejected(`${path} has ${found[0]} bytes, more than ${maxBytes}`);
    const tmp = mkdtempSync(join(tmpdir(), "patrol-down-"));
    try {
      const result = await this.cli(["sandbox", "download", name, path, `${tmp}/`], 300);
      if (result.code !== 0) throw this.fail(`download ${path}`, result);
      const data = new Uint8Array(readFileSync(join(tmp, basename(path))));
      if (sha256Hex(data) !== found[1]) throw new RuntimeDown(`${path} changed while it was read`);
      return data;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  async startTurn(name: string, turnId: string, argv: readonly string[], deadlineS: number): Promise<void> {
    if (!TURN.test(turnId)) throw new RuntimeRejected(`invalid turn id ${JSON.stringify(turnId)}`);
    const script = 'exec setsid -f "$@" </dev/null >/dev/null 2>&1';
    const result = await this.exec(
      name,
      [
        "sh",
        "-c",
        script,
        "sh",
        "env",
        `PATROL_DEADLINE_SECONDS=${Math.trunc(deadlineS)}`,
        "patrol-run",
        turnId,
        "--",
        ...argv,
      ],
      60,
      WORKDIR,
    );
    if (result.code !== 0 && (await this.turnState(name, turnId)).state === "missing") {
      throw this.fail(`start turn ${turnId}`, result);
    }
  }

  async turnState(name: string, turnId: string): Promise<TurnState> {
    const result = await this.sh(name, 'cat "$1" 2>/dev/null || exit 3', [`${RUN_DIR}/${turnId}/state.json`]);
    if (result.code === 3) return { state: "missing", exit_code: null, timed_out: false, started: null, ended: null };
    if (result.code !== 0) throw this.fail(`state of ${turnId}`, result);
    const body = JSON.parse(decode(result.stdout)) as {
      state?: string;
      exit_code?: number | null;
      timed_out?: boolean;
      started?: number | null;
      ended?: number | null;
    };
    return {
      state: body.state === "exited" ? "exited" : "running",
      exit_code: body.exit_code ?? null,
      timed_out: Boolean(body.timed_out),
      started: body.started ?? null,
      ended: body.ended ?? null,
    };
  }

  async stopTurn(name: string, turnId: string): Promise<boolean> {
    if ((await this.status(name)) === "missing") return true;
    if ((await this.turnState(name, turnId)).state !== "running") return true;
    const script = [
      'pid=$(sed -n \'s/.*"pid":\\([0-9]*\\).*/\\1/p\' "$1")',
      '[ -n "$pid" ] || exit 0',
      'kill -TERM -- "-$pid" 2>/dev/null',
      'for i in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || exit 0; sleep 1; done',
      'kill -KILL -- "-$pid" 2>/dev/null',
      "sleep 1",
      'kill -0 "$pid" 2>/dev/null && exit 4',
      "exit 0",
    ].join("; ");
    const result = await this.sh(name, script, [`${RUN_DIR}/${turnId}/state.json`], 30);
    return result.code === 0;
  }

  async *follow(name: string, path: string, offset: number): AsyncIterable<Uint8Array> {
    checkPath(path);
    const proc = Bun.spawn(
      [...this.base, "sandbox", "exec", name, "--no-tty", "--", "tail", "-c", `+${offset + 1}`, "-F", path],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    const reader = proc.stdout.getReader();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (next.value.byteLength > 0) yield next.value;
      }
    } finally {
      reader.releaseLock();
      proc.kill();
      await proc.exited;
    }
    throw new RuntimeDown(`stream of ${path} ended`);
  }

  private async cli(args: readonly string[], timeout = 60, ambiguous = false): Promise<Completed> {
    try {
      return await this.run([...this.base, ...args], timeout);
    } catch (error) {
      if (error instanceof TimeoutError) {
        const what = args.slice(0, 2).join(" ");
        const message = `openshell ${what} timed out`;
        throw ambiguous ? new RuntimeAmbiguous(message) : new RuntimeDown(message);
      }
      if (isSystemError(error)) throw new RuntimeDown(`openshell: ${error.message}`);
      throw error;
    }
  }

  private fail(what: string, result: Completed): RuntimeDown | RuntimeRejected {
    const rejected = GONE.some((token) => result.err.includes(token)) || result.err.toLowerCase().includes("invalid");
    const message = `${what}: ${result.err || `exit ${result.code}`}`;
    return rejected ? new RuntimeRejected(message) : new RuntimeDown(message);
  }

  private exec(name: string, argv: readonly string[], timeout = 60, workdir?: string): Promise<Completed> {
    const extra = workdir ? ["--workdir", workdir] : [];
    return this.cli(["sandbox", "exec", name, "--no-tty", ...extra, "--", ...argv], timeout);
  }

  private sh(name: string, script: string, args: readonly string[], timeout = 60): Promise<Completed> {
    return this.exec(name, ["sh", "-c", script, "sh", ...args], timeout);
  }
}

function checkName(name: string): void {
  if (!NAME.test(name)) throw new RuntimeRejected(`invalid sandbox name ${JSON.stringify(name)}`);
}

function checkPath(path: string): void {
  if (!path.startsWith("/sandbox/") || path.split("/").includes("..") || path.includes("\0") || path.includes("\n")) {
    throw new RuntimeRejected(`refusing path ${JSON.stringify(path)}`);
  }
}

function sortedEntries(record: Readonly<Record<string, string>>): [string, string][] {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function isSystemError(error: unknown): error is Error {
  return error instanceof Error && "code" in error;
}
