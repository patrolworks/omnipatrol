/** Turn one OpenCodeReview JSON report into the comments to post and the findings to keep. */

import { sha256Hex } from "@omnipatrol/kernel";
import type { ReviewPost } from "../forge/ports.ts";
import type { PullFinding } from "./port.ts";

export const SUMMARY_MARKER = "<!-- ocr-summary -->";
export const ERROR_MARKER = "<!-- ocr-error -->";
const LIMIT = 60_000;
const NOTE = "\n\nOpenCodeReview summary truncated.";

export type RenderedReview = {
  summary: string;
  /** Extra issue comments. Each one starts with `<!-- ocr-summary-part:<run>-<attempt>: -->`. */
  parts: string[];
  comments: ReviewPost[];
};

type Finding = {
  path: string;
  start: number | null;
  end: number | null;
  content: string;
};

/**
 * `runId` is a number that names this run and `attempt` stays 1.
 * Inline comments carry `<!-- ocr-<run>-<attempt>-<16 hex> -->`.
 * A report with no findings has the summary marker and no run tag, so `/fix` drops older notes.
 */
export function renderReview(runId: string, attempt: number, raw: unknown): RenderedReview {
  if (!/^\d+$/.test(runId) || !Number.isSafeInteger(attempt) || attempt < 1)
    throw new Error("OpenCodeReview run id is not usable");
  const findings = findingsOf(raw);
  if (findings.length === 0) {
    return {
      summary: `${SUMMARY_MARKER}\n✅ **OpenCodeReview**: No comments generated. Looks good to me.`,
      parts: [],
      comments: [],
    };
  }
  const comments: ReviewPost[] = [];
  const sections: string[] = [];
  findings.forEach((finding, index) => {
    const posted = inlinePost(runId, attempt, index, finding);
    if (posted) comments.push(posted);
    else sections.push(sectionOf(finding));
  });
  const header = [
    SUMMARY_MARKER,
    `<!-- ocr-summary-run:${runId}-${attempt} -->`,
    `**OpenCodeReview**: ${findings.length} comment(s).`,
  ].join("\n");
  return { summary: fit(header, sections), parts: [], comments };
}

/** Findings GitHub rejected as inline comments. They stay in this run's summary, under `### 📄`. */
export function appendUnposted(summary: string, missed: readonly ReviewPost[]): string {
  if (missed.length === 0) return summary;
  const sections = missed.map((comment) => {
    const text = comment.body.replace(/<!--[\s\S]*?-->/g, "").trim();
    return `### 📄 \`${safePath(comment.path)}\` (L${comment.line})\n\nGitHub could not post this as an inline comment.\n\n${text}`;
  });
  return fit(summary, sections);
}

export function failureNote(reason: string): string {
  const text = reason.replace(/\s+/g, " ").trim().slice(0, 1500);
  return `${ERROR_MARKER}\nOpenCodeReview failed: ${text || "unknown error"}`;
}

/** The findings of a report as the providers' common shape. The report gives no severity: each one is major. */
export function reportFindings(raw: unknown): PullFinding[] {
  return findingsOf(raw).map((finding) => ({
    severity: "major",
    category: "open-code-review",
    location: finding.path ? (finding.end != null ? `${finding.path}:${finding.end}` : finding.path) : null,
    summary: finding.content.replace(/\s+/g, " ").trim().slice(0, 500),
  }));
}

function findingsOf(raw: unknown): Finding[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("OpenCodeReview did not return a review report");
  const comments = (raw as { comments?: unknown }).comments;
  if (comments == null) return [];
  if (!Array.isArray(comments)) throw new Error("OpenCodeReview did not return a review report");
  return comments.flatMap(oneFinding);
}

function oneFinding(row: unknown): Finding[] {
  if (!row || typeof row !== "object") return [];
  const record = row as Record<string, unknown>;
  const content = commentText(record);
  if (!content) return [];
  return [
    {
      path: typeof record.path === "string" ? record.path.trim() : "",
      start: lineNumber(record.start_line),
      end: lineNumber(record.end_line),
      content,
    },
  ];
}

function commentText(record: Record<string, unknown>): string {
  const content = typeof record.content === "string" ? record.content.trim() : "";
  if (!content) return "";
  const suggestion = typeof record.suggestion_code === "string" ? record.suggestion_code.trim() : "";
  const existing = typeof record.existing_code === "string" ? record.existing_code.trim() : "";
  const text =
    suggestion && existing
      ? `${content}\n\n**Suggestion:**\n\`\`\`suggestion\n${suggestion.slice(0, 4000)}\n\`\`\``
      : content;
  return text.slice(0, 8000);
}

function lineNumber(value: unknown): number | null {
  const number =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null;
  if (number == null || !Number.isSafeInteger(number) || number < 1) return null;
  return number;
}

function inlinePost(runId: string, attempt: number, index: number, finding: Finding): ReviewPost | null {
  const span = spanOf(finding);
  if (!span || !usablePath(finding.path)) return null;
  const hex = sha256Hex(encode(`${runId}:${attempt}:${index}:${finding.path}:${finding.content}`)).slice(0, 16);
  return {
    path: finding.path,
    line: span.line,
    start_line: span.start,
    body: `<!-- ocr-${runId}-${attempt}-${hex} -->\n${finding.content}`,
  };
}

function spanOf(finding: Finding): { line: number; start: number | null } | null {
  const end = finding.end;
  if (end == null) return null;
  const start = finding.start;
  if (start == null || start === end) return { line: end, start: null };
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  return { line: high, start: low };
}

function usablePath(path: string): boolean {
  return path.length > 0 && !path.startsWith("/") && !path.split("/").includes("..") && !/[\r\n`]/.test(path);
}

function sectionOf(finding: Finding): string {
  const path = safePath(finding.path || "unknown");
  const where =
    finding.start != null && finding.end != null && finding.start !== finding.end
      ? ` (L${finding.start}-L${finding.end})`
      : finding.end != null
        ? ` (L${finding.end})`
        : "";
  return `### 📄 \`${path}\`${where}\n\n${finding.content}`;
}

function safePath(path: string): string {
  return path.replaceAll("`", "").replaceAll("\n", " ");
}

function fit(header: string, sections: readonly string[]): string {
  let body = header;
  let truncated = false;
  for (const section of sections) {
    const next = `${body}\n\n${section}`;
    if (utf8(next) + utf8(NOTE) > LIMIT) {
      truncated = true;
      break;
    }
    body = next;
  }
  return truncated ? `${body}${NOTE}` : body;
}

function utf8(text: string): number {
  return encode(text).length;
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
