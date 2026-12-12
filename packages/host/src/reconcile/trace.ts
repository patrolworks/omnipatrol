/** Markdown traces. Worker text is data: it cannot forge markers or leak tokens. */

const MAX_BODY = 60_000;

export type CandidateRow = {
  slot: string;
  role: string;
  state: string;
  seconds: number | null;
  tokens: number;
  identity: string | null;
  note: string;
};

export type DecisionTrace = {
  decision_id: string;
  kind: "handoff" | "intervention" | "ready" | "merge";
  text: string;
  refs: string[];
};

export function sanitize(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replaceAll("<!--", "&lt;!--")
    .replaceAll("-->", "--&gt;")
    .replaceAll("@", "@\u200b");
}

export function marker(idKey: string, ids: Record<string, unknown>): string {
  const id = ids[idKey];
  const rest = Object.fromEntries(Object.entries(ids).filter(([key]) => key !== idKey));
  return `<!-- patrol-trace-v1 ${JSON.stringify({ [idKey]: id, ...rest })} -->`;
}

export function markerKey(kind: string, value: string): string {
  return `<!-- patrol-trace-v1 {"${kind}":${JSON.stringify(value)}`;
}

export function renderRound(
  roundId: string,
  stage: string,
  attempt: number,
  maxAttempts: number,
  rows: readonly CandidateRow[],
  status: string,
): string {
  const title = stage.replaceAll("-", " ").replace(/\b\w/g, (char) => char.toUpperCase());
  const lines = [
    `### ${title} · attempt ${attempt}/${maxAttempts} — ${status}`,
    "",
    "| Candidate | Role | State | Time | Tokens | Who | Note |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const row of rows) {
    const time = row.seconds == null ? "–" : `${row.seconds}s`;
    const who = row.identity ? sanitize(row.identity) : "hidden";
    const note = clip(sanitize(row.note), 300).replaceAll("|", "/").replaceAll("\n", " ");
    lines.push(`| ${row.slot} | ${row.role} | ${row.state} | ${time} | ${row.tokens || "–"} | ${who} | ${note} |`);
  }
  lines.push("", marker("round_id", { round_id: roundId, stage, attempt }));
  return lines.join("\n");
}

export function renderScoreboard(input: {
  selectionId: string;
  phase: string;
  attempt: number;
  categories: readonly [string, number][];
  scores: Record<string, Record<string, number>>;
  totals: Record<string, number>;
  reasons: Record<string, string>;
  identities: Record<string, string>;
  tokens: Record<string, number>;
  seconds: Record<string, number | null>;
  winner: string | null;
  tiebreak: string | null;
  threshold: number;
}): string {
  const head = `| Candidate | Who | ${input.categories.map(([id, weight]) => `${id} (×${weight})`).join(" | ")} | Total | Tokens | Time | Result |`;
  const winner = input.winner
    ? `Winner: **${input.winner}**${input.tiebreak ? ` (tie broken by ${input.tiebreak})` : ""}.`
    : "No candidate reached the bar; each one gets its own feedback.";
  const lines = [
    `### ${input.phase} · attempt ${input.attempt} — scoreboard`,
    "",
    `Bar: ${formatG(input.threshold)}/100. ${winner}`,
    "",
    head,
    `|${"---|".repeat(input.categories.length + 6)}`,
  ];
  for (const slot of Object.keys(input.identities).sort()) {
    const scores = input.scores[slot] ?? {};
    const cells = input.categories.map(([id]) => String(scores[id] ?? "–")).join(" | ");
    const result = slot === input.winner ? "winner" : input.reasons[slot] || "eligible";
    const sec = input.seconds[slot];
    const total = input.totals[slot];
    lines.push(
      `| ${slot} | ${sanitize(input.identities[slot] ?? "")} | ${cells} | ${total == null ? "–" : pyNum(total)} | ${
        input.tokens[slot] || "–"
      } | ${sec == null ? "–" : `${sec}s`} | ${clip(sanitize(result), 200).replaceAll("|", "/")} |`,
    );
  }
  lines.push(
    "",
    marker("selection_id", {
      selection_id: input.selectionId,
      phase: input.phase,
      attempt: input.attempt,
      winner: input.winner,
    }),
  );
  return lines.join("\n");
}

export function renderArtifact(kind: string, artifactId: string, sha: string, text: string): string {
  let body = sanitize(text);
  if (body.length > MAX_BODY - 1000) {
    body = `${clip(body, MAX_BODY - 2000)}\n\n(the full text is kept by Patrol under this artifact id)`;
  }
  return (
    `### ${kind.charAt(0).toUpperCase()}${kind.slice(1)} \`${artifactId}\`\nsha256:${sha}\n\n${body}\n\n` +
    marker("artifact_id", { artifact_id: artifactId, kind, sha256: sha })
  );
}

export function renderDecision(decision: DecisionTrace): string {
  const refs = decision.refs.length > 0 ? `\n\nRefs: ${decision.refs.join(", ")}` : "";
  return (
    `**Patrol · ${decision.kind}**\n\n${clip(sanitize(decision.text), MAX_BODY - 2000)}${refs}\n\n` +
    marker("decision_id", { decision_id: decision.decision_id, kind: decision.kind })
  );
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 20)}\n… (truncated)`;
}

function pyNum(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

function formatG(value: number): string {
  return String(value);
}
