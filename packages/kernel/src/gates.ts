/** Checks the bridge runs itself. A failed gate makes a candidate ineligible. */

import type { GateId, Rubric } from "./rubrics.ts";

export type Checks = "success" | "failure" | "pending" | "infra";
export type GateResult = { id: GateId; passed: boolean; detail: string };

const REQUIREMENT = /^\s*(?:[-*]\s+)?(?:\*\*)?(R\d+)(?:\*\*)?\s*[:.)]/gm;
const REFERENCE = /\bR\d+\b/g;
const HEADING = /^#{1,3}\s+(.+?)\s*$/gm;
const TASK = /^###\s+Task\b.*$/gim;
const HEADING_MARK = /^#{1,3}\s+/gm;
const DELETED = /^diff --git a\/(\S+) b\/\S+\n(?:old mode .*\n|new mode .*\n)*deleted file mode/gm;
const TEST_PATH = /(^|\/)tests?\/|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|\.(test|spec)\.[jt]sx?$/;

export function requirementIds(spec: string): string[] {
  return [...new Set([...spec.matchAll(REQUIREMENT)].map((match) => capture(match, 1)))].sort(
    (a, b) => Number(a.slice(1)) - Number(b.slice(1)),
  );
}

export function specGates(spec: string, rubric: Rubric): GateResult[] {
  const ids = requirementIds(spec);
  return keep(
    [
      gate("contract_valid", true),
      sections(spec, rubric.required_sections),
      gate("requirement_ids", ids.length > 0, ids.length > 0 ? "" : "no requirement written as `R1: ...`"),
      size(spec, rubric),
    ],
    rubric,
  );
}

export function planGates(plan: string, spec: string, rubric: Rubric): GateResult[] {
  const mentioned = new Set([...plan.matchAll(REFERENCE)].map((match) => capture(match, 0)));
  const missing = requirementIds(spec).filter((id) => !mentioned.has(id));
  const tasks = taskSections(plan);
  const untested = tasks
    .filter((task) => !task.toLowerCase().includes("test"))
    .map((task) => (task.split("\n")[0] ?? "").replace(/^[# ]+/, ""));
  const taskDetail =
    tasks.length === 0
      ? "no `### Task` sections"
      : untested.length > 0
        ? `without a test: ${untested.slice(0, 5).join(", ")}`
        : "";
  return keep(
    [
      gate("contract_valid", true),
      gate(
        "requirements_covered",
        missing.length === 0,
        missing.length > 0 ? `not covered: ${missing.join(", ")}` : "",
      ),
      gate("tasks_have_tests", tasks.length > 0 && untested.length === 0, taskDetail),
      size(plan, rubric),
    ],
    rubric,
  );
}

export function buildGates(
  patch: Uint8Array,
  applies: boolean,
  whyNot: string,
  checks: Checks,
  rubric: Rubric,
): GateResult[] {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(patch);
  const deleted = [...text.matchAll(DELETED)].map((match) => capture(match, 1)).filter((path) => TEST_PATH.test(path));
  return keep(
    [
      gate("contract_valid", true),
      gate("patch_applies", applies, whyNot),
      gate("required_checks_pass", checks === "success", checks === "success" ? "" : `required checks: ${checks}`),
      gate(
        "no_tests_deleted",
        deleted.length === 0,
        deleted.length > 0 ? `deletes ${deleted.slice(0, 5).join(", ")}` : "",
      ),
    ],
    rubric,
  );
}

function taskSections(plan: string): string[] {
  const tasks: string[] = [];
  for (const match of plan.matchAll(TASK)) {
    const start = match.index ?? 0;
    const heading = new RegExp(HEADING_MARK.source, HEADING_MARK.flags);
    heading.lastIndex = start + match[0].length;
    const following = heading.exec(plan);
    tasks.push(plan.slice(start, following?.index ?? plan.length));
  }
  return tasks;
}

function sections(text: string, wanted: readonly string[]): GateResult {
  const have = new Set([...text.matchAll(HEADING)].map((match) => capture(match, 1).toLowerCase()));
  const missing = wanted.filter((section) => !have.has(section.toLowerCase()));
  return gate("required_sections", missing.length === 0, missing.length > 0 ? `missing: ${missing.join(", ")}` : "");
}

function size(text: string, rubric: Rubric): GateResult {
  const bytes = new TextEncoder().encode(text).length;
  const ok = rubric.max_bytes === null || bytes <= rubric.max_bytes;
  return gate("max_size", ok, ok ? "" : `${bytes} bytes > ${rubric.max_bytes}`);
}

function keep(results: GateResult[], rubric: Rubric): GateResult[] {
  const allowed = new Set<string>(rubric.gates);
  return results.filter((result) => allowed.has(result.id));
}

function gate(id: GateId, passed: boolean, detail = ""): GateResult {
  return { id, passed, detail };
}

function capture(match: RegExpMatchArray, index: number): string {
  const value = match.at(index);
  if (value === undefined) throw new Error(`missing regex capture ${index}`);
  return value;
}
