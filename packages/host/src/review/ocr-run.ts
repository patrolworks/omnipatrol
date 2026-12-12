/** Run `ocr` on two commits with the model settings kept out of git's argv. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskKnown, redactText } from "../tracepatrol/redact.ts";

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const COMMAND = /^[A-Za-z0-9._/-]+$/;
const LANGUAGE = /^[A-Za-z0-9 ._-]+$/;
const MODEL = /^[A-Za-z0-9._:/+-]+$/;
const STDOUT_LIMIT = 2_000_000;
const STDERR_LIMIT = 16_000;
const EXTRA_BODY = '{"thinking":{"type":"disabled"}}';

export type ReviewRun = {
  command: string;
  repo: string;
  base: string;
  head: string;
  language: string;
  url: string;
  model: string;
  llmToken: string;
  useAnthropic: boolean;
  timeoutMs: number;
};

/**
 * Clone nothing: the two commits are brought by the repository backend into a throwaway repository (`fetch`), and the
 * head is checked out there.
 */
export async function reviewDiff(input: ReviewRun, fetch: (dir: string) => Promise<void>): Promise<string> {
  validate(input);
  const dir = mkdtempSync(join(tmpdir(), "patrol-ocr-"));
  const signal = AbortSignal.timeout(input.timeoutMs);
  try {
    await fetch(dir);
    await git(dir, ["checkout", "--detach", "--quiet", `refs/patrol/${input.head}`], signal);
    return await runOcr(input, dir, signal);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `ocr config` and `ocr review` in `dir`. Tests point `command` at a script and skip the fetch. */
export async function runOcr(
  input: ReviewRun,
  dir: string,
  signal = AbortSignal.timeout(input.timeoutMs),
): Promise<string> {
  validate(input);
  const env = ocrEnv(dir, input);
  const set = (key: string, value: string) =>
    run([input.command, "config", "set", key, value], dir, signal, env, false);
  await set("llm.auth_token", "");
  await set("llm.url", input.url);
  await set("llm.model", input.model);
  await set("llm.use_anthropic", input.useAnthropic ? "true" : "false");
  await set("llm.protocol", input.useAnthropic ? "anthropic" : "openai");
  await set("llm.auth_token_cmd", 'printf "%s" "$OCR_LLM_TOKEN"');
  await set("llm.extra_body", EXTRA_BODY);
  await set("language", input.language);
  const seconds = String(Math.max(60, Math.floor(input.timeoutMs / 1000) - 30));
  return run(
    [
      input.command,
      "review",
      "--from",
      input.base,
      "--to",
      input.head,
      "--audience",
      "agent",
      "--format",
      "json",
      "--timeout",
      seconds,
    ],
    dir,
    signal,
    env,
    true,
  );
}

function validate(input: ReviewRun): void {
  if (!REPO.test(input.repo)) throw new Error("OpenCodeReview repository is not usable");
  if (!SHA.test(input.base) || !SHA.test(input.head)) throw new Error("OpenCodeReview commit is not usable");
  if (!COMMAND.test(input.command) || input.command.split("/").includes(".."))
    throw new Error("OpenCodeReview command is not usable");
  // A relative path would be resolved inside the throwaway repository, not on PATH.
  if (input.command.includes("/") && !input.command.startsWith("/"))
    throw new Error("OpenCodeReview command is not usable");
  if (!LANGUAGE.test(input.language)) throw new Error("OpenCodeReview language is not usable");
  if (!MODEL.test(input.model)) throw new Error("OpenCodeReview model is not usable");
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new Error("OpenCodeReview model URL is not usable");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("OpenCodeReview model URL is not usable");
}

function ocrEnv(dir: string, input: ReviewRun): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    TMPDIR: dir,
    LANG: "C.UTF-8",
    OCR_NO_UPDATE: "1",
    OCR_LLM_URL: input.url,
    OCR_LLM_TOKEN: input.llmToken,
    OCR_LLM_MODEL: input.model,
    OCR_USE_ANTHROPIC: input.useAnthropic ? "true" : "false",
  };
}

async function git(
  dir: string,
  args: string[],
  signal: AbortSignal,
  extra: Record<string, string> = {},
): Promise<void> {
  await run(["git", ...args], dir, signal, { ...gitEnv(dir), ...extra }, false);
}

function gitEnv(dir: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
}

async function run(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  env: Record<string, string>,
  keepStdout: boolean,
): Promise<string> {
  const tool = args[0] === "git" ? "git" : "OpenCodeReview";
  let child: Bun.Subprocess;
  try {
    child = Bun.spawn(args, { cwd, env, signal, stdout: "pipe", stderr: "pipe" });
  } catch (exc) {
    throw clean(exc, tool === "git" ? "git is not available" : "OpenCodeReview could not start", tool);
  }
  const stdout = readCapped(child.stdout, keepStdout ? STDOUT_LIMIT : STDERR_LIMIT, () => {
    if (keepStdout) stop(child);
  });
  const stderr = readCapped(child.stderr, STDERR_LIMIT);
  let code: number;
  try {
    code = await child.exited;
  } catch (exc) {
    throw clean(exc, `${tool} timed out`, tool);
  }
  const out = await stdout;
  const err = await stderr;
  if (keepStdout && out.overflow) throw new Error("OpenCodeReview output exceeded 2MB");
  if (code === 0) return out.text;
  const trimmed = out.text.trim();
  if (keepStdout && trimmed.startsWith("{") && trimmed.endsWith("}")) return out.text;
  const detail = scrub(err.text, [env.OCR_LLM_TOKEN]).trim().slice(-1500);
  throw new Error(detail || `${tool} exited ${code}`);
}

async function readCapped(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  limit: number,
  onOverflow?: () => void,
): Promise<{ text: string; overflow: boolean }> {
  if (!stream || typeof stream === "number") return { text: "", overflow: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let used = 0;
  let overflow = false;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (used >= limit) {
        if (!overflow) onOverflow?.();
        overflow = true;
        continue;
      }
      const room = limit - used;
      if (next.value.byteLength > room) {
        chunks.push(next.value.subarray(0, room));
        used = limit;
        overflow = true;
        onOverflow?.();
        continue;
      }
      chunks.push(next.value);
      used += next.value.byteLength;
    }
  } catch {
    overflow = true;
  } finally {
    reader.releaseLock();
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), overflow };
}

function stop(child: Bun.Subprocess): void {
  try {
    child.kill();
  } catch {
    // The process has already exited.
  }
}

/** The policy's mask of the values this job knows, over the mask of the shapes: one call, not a loop of its own. */
function scrub(text: string, secrets: readonly (string | undefined)[]): string {
  return maskKnown(redactText(text), secrets);
}

function clean(exc: unknown, fallback: string, tool: "git" | "OpenCodeReview"): Error {
  if (exc instanceof Error && (exc.name === "TimeoutError" || exc.name === "AbortError"))
    return new Error(`${tool} timed out`);
  const message = exc instanceof Error ? scrub(exc.message, []).slice(0, 1500) : "";
  return new Error(message || fallback);
}
