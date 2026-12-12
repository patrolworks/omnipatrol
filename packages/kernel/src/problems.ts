/** One shape for everything that went wrong (`patrol.problem.v1`), so repetitions can be counted. */

export const PROBLEM_SCHEMA = "patrol.problem.v1";
export const PROBLEM_KINDS = ["quota", "infra", "contract", "checkout", "ineligible", "ci", "blocked"] as const;

export type ProblemRow = {
  card_id: string;
  /** The issue a person knows the card by. */
  issue: string;
  execution_id: string | null;
  kind: string;
  signature: string;
  summary: string;
  at: number;
};

export type ProblemGroup = {
  kind: string;
  signature: string;
  count: number;
  issues: string[];
  last: number;
  example: string;
};

export function signature(summary: string): string {
  let text = summary.toLowerCase().trim();
  const noise: Array<[RegExp, string]> = [
    [/\b[a-z]{3} \d{1,2}(?:st|nd|rd|th)?, \d{4},? \d{1,2}:\d{2} ?[ap]m\b/g, "<time>"],
    [/\b(?:[a-z]-)?[0-9a-f]{7,64}\b/g, "<id>"],
    [/https?:\/\/\S+/g, "<url>"],
    [/\d+/g, "#"],
    [/\s+/g, " "],
  ];
  for (const [pattern, replacement] of noise) text = text.replace(pattern, replacement);
  return text.slice(0, 200);
}

export function classify(reason: string): string {
  if (reason.startsWith("quota: ")) return "quota";
  if (reason.startsWith("invalid result") || reason.startsWith("result observed") || reason.includes("final message")) {
    return "contract";
  }
  if (reason.startsWith("checkout")) return "checkout";
  return "infra";
}

export function group(rows: readonly ProblemRow[]): ProblemGroup[] {
  const groups = new Map<string, ProblemRow[]>();
  for (const row of rows) {
    const key = `${row.kind}\0${row.signature}`;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  const out: ProblemGroup[] = [];
  for (const list of groups.values()) {
    const last = list.reduce((best, row) => (row.at >= best.at ? row : best));
    out.push({
      kind: last.kind,
      signature: last.signature,
      count: list.length,
      issues: [...new Set(list.map((row) => row.issue))].sort(),
      last: last.at,
      example: last.summary,
    });
  }
  return out.sort((a, b) => b.count - a.count || b.last - a.last);
}
