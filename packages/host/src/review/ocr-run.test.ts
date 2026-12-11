import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ReviewRun, reviewDiff, runOcr } from "./ocr-run.ts";

const base = "a".repeat(40);
const head = "b".repeat(40);

function input(command: string): ReviewRun {
  return {
    command,
    repo: "o/r",
    base,
    head,
    language: "Portuguese",
    url: "https://example.test/v1/chat/completions",
    model: "demo-model",
    llmToken: "secret-token-value",
    useAnthropic: false,
    timeoutMs: 120_000,
  };
}

test("ocr is configured without putting the model token on the command line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patrol-ocr-test-"));
  try {
    const command = join(dir, "ocr");
    writeFileSync(
      command,
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/argv.log"\nif [ "$1" = review ]; then printf \'%s\\n\' \'{"comments":[]}\'; fi\n',
    );
    chmodSync(command, 0o700);
    const stdout = await runOcr(input(command), dir);
    expect(stdout.trim()).toBe('{"comments":[]}');
    const log = readFileSync(join(dir, "argv.log"), "utf8");
    expect(log).toContain("config set language Portuguese");
    expect(log).toContain("config set llm.protocol openai");
    expect(log).toContain(`review --from ${base} --to ${head} --audience agent --format json`);
    expect(log).not.toContain("secret-token-value");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a relative command is refused before it can run inside the throwaway repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patrol-ocr-test-"));
  try {
    await expect(runOcr(input("bin/ocr"), dir)).rejects.toThrow("OpenCodeReview command is not usable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config output is drained, and a model token on stderr is not returned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patrol-ocr-test-"));
  try {
    const command = join(dir, "ocr");
    writeFileSync(
      command,
      '#!/bin/sh\nif [ "$1" = review ]; then printf \'%s\\n\' "$OCR_LLM_TOKEN" >&2; exit 1; fi\ndd if=/dev/zero bs=1024 count=64 2>/dev/null\n',
    );
    chmodSync(command, 0o700);
    await expect(runOcr(input(command), dir)).rejects.toThrow("[redacted]");
    try {
      await runOcr(input(command), dir);
    } catch (exc) {
      const message = exc instanceof Error ? exc.message : "";
      expect(message).not.toContain("secret-token-value");
      expect(message).not.toContain("OpenCodeReview exited");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a commit that is not a sha is refused before git runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patrol-ocr-test-"));
  try {
    await expect(reviewDiff({ ...input(join(dir, "ocr")), base: "not-a-sha" }, async () => {})).rejects.toThrow(
      "OpenCodeReview commit is not usable",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
