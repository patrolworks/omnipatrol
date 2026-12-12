import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { loadConfig } from "./load.ts";

type Raw = { github?: Record<string, unknown>; open_code_review?: Record<string, unknown> };

/** The example configuration, adjusted. */
function load(adjust?: (raw: Raw) => void) {
  const raw = parse(readFileSync(join(import.meta.dir, "../../../omnipatrol.example.yaml"), "utf8")) as Raw;
  adjust?.(raw);
  const dir = mkdtempSync(join(tmpdir(), "patrol-config-"));
  for (const named of ["deployment/host-image/policy.yaml", "rubrics", "plugins"])
    cpSync(join(import.meta.dir, "../../..", named), join(dir, named), { recursive: true });
  const path = join(dir, "omnipatrol.yaml");
  writeFileSync(path, stringify(raw));
  return loadConfig(path);
}

test("open code review stays off when the section is omitted", async () => {
  const cfg = load((raw) => {
    delete raw.open_code_review;
  });
  expect(cfg.openCodeReview).toBeNull();
});

test("open code review reads the names of its secrets", async () => {
  const cfg = load((raw) => {
    raw.open_code_review = { token_env: "PATROL_OCR_LLM_TOKEN" };
  });
  expect(cfg.openCodeReview).toMatchObject({
    command: "ocr",
    token_env: "PATROL_OCR_LLM_TOKEN",
    use_anthropic: false,
    language: "Portuguese",
    url_env: "PATROL_OCR_LLM_URL",
  });
});

test("the GitHub Project is optional", async () => {
  const without = load();
  expect(without.github.project).toBeUndefined();
  const withOne = load((raw) => {
    raw.github = { project: { owner: "equipe", number: 7 } };
  });
  expect(withOne.github.project).toEqual({ owner: "equipe", number: 7, stage_field: "Status" });
});
