/** Task, result and hashing contracts shared by every component. */

import { createHash } from "node:crypto";
import { z } from "zod";

export const MAX_RESULT_BYTES = 256 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const GIT_SHA = /^[0-9a-f]{40}$/;
const FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const STAGES = ["spec", "spec-review", "plan", "plan-review", "build", "build-review"] as const;
export type Stage = (typeof STAGES)[number];
export const PHASES = ["Spec", "Plan", "Build"] as const;
export type Phase = (typeof PHASES)[number];
export const SLOTS = ["A", "B", "C"] as const;
export type Slot = (typeof SLOTS)[number];

export class ContractError extends Error {
  readonly code: "size" | "syntax" | "schema" | "identity" | "inputs";

  constructor(code: ContractError["code"], message: string) {
    super(message);
    this.name = "ContractError";
    this.code = code;
  }
}

export function phaseOf(stage: Stage): Phase {
  const base = stage.replace(/-review$/, "");
  return (base.charAt(0).toUpperCase() + base.slice(1)) as Phase;
}

export function isReview(stage: Stage): stage is "spec-review" | "plan-review" | "build-review" {
  return stage.endsWith("-review");
}

export function producerOf(phase: Phase): Stage {
  return phase.toLowerCase() as Stage;
}

export function reviewerOf(phase: Phase): Stage {
  return `${phase.toLowerCase()}-review` as Stage;
}

export function canonicalJson(obj: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(sortValue(obj)));
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function issueSnapshotHash(title: string, body: string | null): string {
  const norm = (value: string | null) => (value ?? "").replaceAll("\r\n", "\n");
  return sha256Hex(canonicalJson({ title: norm(title), body: norm(body) }));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([key, inner]) => [key, sortValue(inner)]));
  }
  return value;
}

const text = z.string().min(1);
const sha256 = z.string().regex(SHA256);
const gitSha = z.string().regex(GIT_SHA);
const stageSchema = z.enum(STAGES);
const slotSchema = z.enum(SLOTS);

const inputRefSchema = z.strictObject({ kind: text, id: text, sha256 });
const outputRefSchema = z.strictObject({ kind: text, filename: z.string().regex(FILENAME) });
const issueRefSchema = z.strictObject({ number: z.int(), snapshot_sha256: sha256 });
const repositoryRefSchema = z.strictObject({ base_sha: gitSha, expected_head_sha: gitSha });
const profileRefSchema = z.strictObject({ name: text, sha256 });
const limitsSchema = z.strictObject({ deadline_seconds: z.int() });

export const taskEnvelopeSchema = z.strictObject({
  schema_version: z.literal(1),
  execution_id: text,
  card_id: text,
  generation: z.int(),
  stage: stageSchema,
  attempt: z.int(),
  candidate: slotSchema,
  issue: issueRefSchema,
  repository: repositoryRefSchema,
  profile: profileRefSchema,
  inputs: z.array(inputRefSchema),
  feedback: z.array(z.string()),
  limits: limitsSchema,
});

const categoryScoreSchema = z.strictObject({
  score: z.int().min(0).max(4),
  evidence: text,
});
const findingSchema = z.strictObject({
  severity: z.enum(["blocking", "major", "minor"]),
  category: text,
  summary: text,
  location: z.string().nullable().default(null),
});

const resultBase = {
  schema_version: z.literal(1),
  execution_id: text,
  stage: stageSchema,
  summary: text,
  observed_head_sha: gitSha,
  inputs: z.array(inputRefSchema),
  outputs: z.array(outputRefSchema).default([]),
  prerequisite: z.string().nullable().default(null),
  /** The skills the agent read, by full name. Names outside its bundle are dropped by the bridge. */
  skills_used: z.array(z.string()).default([]),
};

export const producerResultSchema = z.strictObject({
  ...resultBase,
  status: z.enum(["succeeded", "blocked"]),
  scope: z.array(text).default([]),
});

export const scoreResultSchema = z.strictObject({
  ...resultBase,
  status: z.enum(["scored", "blocked"]),
  candidate: slotSchema,
  rubric_sha256: sha256,
  categories: z.record(z.string(), categoryScoreSchema).default({}),
  findings: z.array(findingSchema).default([]),
});

export type InputRef = z.infer<typeof inputRefSchema>;
export type OutputRef = z.infer<typeof outputRefSchema>;
export type TaskEnvelope = z.infer<typeof taskEnvelopeSchema>;
export type ProducerResult = z.infer<typeof producerResultSchema>;
export type CategoryScore = z.infer<typeof categoryScoreSchema>;
export type ScoreFinding = z.infer<typeof findingSchema>;
export type ScoreResult = z.infer<typeof scoreResultSchema>;
export type StageResult = ProducerResult | ScoreResult;

export type ReviewRules = { categories: ReadonlySet<string>; rubric_sha256: string };

export const EXPECTED_OUTPUTS: Record<"spec" | "plan" | "build", Record<string, string>> = {
  spec: { spec: "spec.md" },
  plan: { plan: "plan.md" },
  build: { patch: "changes.patch.txt", "build-report": "build-report.md" },
};

const FENCE = /^\s*```json\s*\n([\s\S]*)\n```\s*$/;

/** Parse one worker result. Anything ambiguous is an error, never an approval. */
export function parseResult(
  raw: string,
  task: TaskEnvelope,
  review: ReviewRules | null = null,
  hostMetadata = false,
): StageResult {
  if (new TextEncoder().encode(raw).length > MAX_RESULT_BYTES) throw new ContractError("size", "result too large");
  const fenced = FENCE.exec(raw);
  const data = parseJsonValue(fenced?.[1] ?? raw);
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new ContractError("syntax", "not a JSON object");
  }
  // The host collects this response from the execution's own sandbox and already knows its input references.
  // Keep the strict external parser available for callers that need the worker's identity assertions.
  if (hostMetadata) Object.assign(data, { execution_id: task.execution_id, inputs: task.inputs });
  if (isReview(task.stage)) {
    const result = parseSchema(scoreResultSchema, data);
    assertScore(result);
    return finishScore(result, task, review);
  }
  const result = parseSchema(producerResultSchema, data);
  assertProducer(result);
  return finishProducer(result, task);
}

/** A stored receipt keeps the score that was accepted, including a 4 that still carries a finding. */
export function loadScoreReceipt(raw: string): ScoreResult {
  const data = parseJsonValue(raw);
  const result = parseSchema(scoreResultSchema, data);
  assertScore(result);
  return result;
}

function finishProducer(result: ProducerResult, task: TaskEnvelope): ProducerResult {
  assertIdentity(result, task);
  return result;
}

function finishScore(result: ScoreResult, task: TaskEnvelope, review: ReviewRules | null): ScoreResult {
  assertIdentity(result, task);
  if (review === null) throw new ContractError("identity", "a score needs the rubric it was given");
  if (result.candidate !== task.candidate || result.rubric_sha256 !== review.rubric_sha256) {
    throw new ContractError("identity", "score belongs to another candidate or rubric");
  }
  if (result.status === "scored" && !sameMembers(Object.keys(result.categories), review.categories)) {
    const want = [...review.categories].sort();
    throw new ContractError("schema", `categories must be exactly ${want.join(", ")}`);
  }
  return normalized(result);
}

function assertIdentity(result: ProducerResult | ScoreResult, task: TaskEnvelope): void {
  if (result.execution_id !== task.execution_id || result.stage !== task.stage) {
    throw new ContractError("identity", "result belongs to another execution or stage");
  }
  if (!sameInputs(result.inputs, task.inputs))
    throw new ContractError("inputs", "result was produced from different inputs");
}

function assertProducer(result: ProducerResult): void {
  if (isReview(result.stage)) throw new ContractError("schema", "producer result for a review stage");
  if (result.status === "blocked") {
    if (!result.prerequisite) throw new ContractError("schema", "blocked requires a concrete prerequisite");
    return;
  }
  const want = EXPECTED_OUTPUTS[result.stage];
  if (!sameOutputs(result.outputs, want))
    throw new ContractError("schema", `outputs must be exactly ${JSON.stringify(want)}`);
  if (result.stage === "plan" && result.scope.length === 0) throw new ContractError("schema", "plan requires a scope");
}

function assertScore(result: ScoreResult): void {
  if (!isReview(result.stage)) throw new ContractError("schema", "score result for a producer stage");
  if (result.status === "blocked") {
    if (!result.prerequisite) throw new ContractError("schema", "blocked requires a concrete prerequisite");
    return;
  }
  for (const finding of result.findings) {
    if (!(finding.category in result.categories)) {
      throw new ContractError("schema", `finding for unknown category ${JSON.stringify(finding.category)}`);
    }
    if (finding.severity === "blocking" && !finding.location) {
      throw new ContractError("schema", "a blocking finding needs a location");
    }
  }
  for (const [name, category] of Object.entries(result.categories)) {
    if (category.score <= 2 && !result.findings.some((finding) => finding.category === name)) {
      throw new ContractError(
        "schema",
        `score ${category.score} for ${JSON.stringify(name)} needs a finding in that category`,
      );
    }
  }
}

function normalized(result: ScoreResult): ScoreResult {
  const flagged = new Set(result.findings.map((finding) => finding.category));
  const categories = Object.fromEntries(
    Object.entries(result.categories).map(([name, category]) => [
      name,
      category.score === 4 && flagged.has(name) ? { ...category, score: 3 } : category,
    ]),
  );
  return { ...result, categories };
}

function sameInputs(left: readonly InputRef[], right: readonly InputRef[]): boolean {
  const key = (input: InputRef) => JSON.stringify([input.kind, input.id, input.sha256]);
  const a = left.map(key).sort();
  const b = right.map(key).sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameOutputs(got: readonly OutputRef[], want: Record<string, string>): boolean {
  const left = got.map((output) => `${output.kind}\0${output.filename}`).sort();
  const right = Object.entries(want)
    .map(([kind, filename]) => `${kind}\0${filename}`)
    .sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameMembers(got: readonly string[], want: ReadonlySet<string>): boolean {
  return got.length === want.size && got.every((name) => want.has(name));
}

function parseSchema<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new ContractError("schema", zodMessage(parsed.error));
  return parsed.data;
}

function zodMessage(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      const keys = issue.code === "unrecognized_keys" ? issue.keys.join(", ") : "";
      const loc = [path, keys].filter(Boolean).join(" ");
      return loc ? `${loc}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

function parseJsonValue(text: string): unknown {
  scanJson(text);
  try {
    return JSON.parse(text);
  } catch (exc) {
    const detail = exc instanceof Error ? exc.message : String(exc);
    throw new ContractError("syntax", `not a single JSON object: ${detail}`);
  }
}

function scanJson(text: string): void {
  let i = 0;
  const fail = (message: string): never => {
    throw new ContractError("syntax", message);
  };
  const skip = () => {
    while (i < text.length && " \n\r\t".includes(text.charAt(i))) i += 1;
  };
  const parseString = (): string => {
    if (text.charAt(i) !== '"') return fail("not a single JSON object: expected string");
    i += 1;
    let out = "";
    while (i < text.length) {
      const c = text.charAt(i);
      if (c === '"') {
        i += 1;
        return out;
      }
      if (c === "\\") {
        const escaped = text.charAt(i + 1);
        const simple: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        };
        if (escaped in simple) {
          out += simple[escaped];
          i += 2;
          continue;
        }
        if (escaped === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16));
          i += 6;
          continue;
        }
        return fail("not a single JSON object: bad escape");
      }
      if (c < " ") return fail("not a single JSON object: bad string");
      out += c;
      i += 1;
    }
    return fail("not a single JSON object: unterminated string");
  };
  const parseNumber = () => {
    const start = i;
    if (text.charAt(i) === "-") i += 1;
    if (text.charAt(i) === "0") i += 1;
    else if (text.charAt(i) >= "1" && text.charAt(i) <= "9")
      while (text.charAt(i) >= "0" && text.charAt(i) <= "9") i += 1;
    else fail("not a single JSON object: bad number");
    if (text.charAt(i) === ".") {
      i += 1;
      if (text.charAt(i) < "0" || text.charAt(i) > "9") fail("not a single JSON object: bad number");
      while (text.charAt(i) >= "0" && text.charAt(i) <= "9") i += 1;
    }
    if (text.charAt(i) === "e" || text.charAt(i) === "E") {
      i += 1;
      if (text.charAt(i) === "+" || text.charAt(i) === "-") i += 1;
      if (text.charAt(i) < "0" || text.charAt(i) > "9") fail("not a single JSON object: bad number");
      while (text.charAt(i) >= "0" && text.charAt(i) <= "9") i += 1;
    }
    if (i === start) fail("not a single JSON object: bad number");
  };
  const parseValue = (): void => {
    skip();
    const c = text.charAt(i);
    if (c === "{") {
      parseObject();
      return;
    }
    if (c === "[") {
      parseArray();
      return;
    }
    if (c === '"') {
      parseString();
      return;
    }
    if (c === "t" && text.startsWith("true", i)) {
      i += 4;
      return;
    }
    if (c === "f" && text.startsWith("false", i)) {
      i += 5;
      return;
    }
    if (c === "n" && text.startsWith("null", i)) {
      i += 4;
      return;
    }
    if (c === "-" || (c >= "0" && c <= "9")) {
      parseNumber();
      return;
    }
    fail("not a single JSON object: unexpected input");
  };
  const parseObject = (): void => {
    i += 1;
    skip();
    const keys = new Set<string>();
    if (text.charAt(i) === "}") {
      i += 1;
      return;
    }
    for (;;) {
      skip();
      const key = parseString();
      if (keys.has(key)) fail(`duplicate key ${JSON.stringify(key)}`);
      keys.add(key);
      skip();
      if (text.charAt(i) !== ":") fail("not a single JSON object: expected colon");
      i += 1;
      parseValue();
      skip();
      if (text.charAt(i) === ",") {
        i += 1;
        continue;
      }
      if (text.charAt(i) === "}") {
        i += 1;
        return;
      }
      fail("not a single JSON object: expected comma or end of object");
    }
  };
  const parseArray = (): void => {
    i += 1;
    skip();
    if (text.charAt(i) === "]") {
      i += 1;
      return;
    }
    for (;;) {
      parseValue();
      skip();
      if (text.charAt(i) === ",") {
        i += 1;
        continue;
      }
      if (text.charAt(i) === "]") {
        i += 1;
        return;
      }
      fail("not a single JSON object: expected comma or end of array");
    }
  };
  parseValue();
  skip();
  if (i !== text.length) fail("not a single JSON object");
}
