import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { loadConfig } from "./load.ts";

const ROOT = join(import.meta.dir, "../../..");
const EXAMPLE = join(ROOT, "omnipatrol.example.yaml");

function load(adjust: (raw: Record<string, unknown>) => void) {
  const raw = parse(readFileSync(EXAMPLE, "utf8")) as Record<string, unknown>;
  adjust(raw);
  const dir = mkdtempSync(join(tmpdir(), "patrol-config-"));
  for (const named of ["deployment/host-image/policy.yaml", "rubrics", "plugins"])
    cpSync(join(ROOT, named), join(dir, named), { recursive: true });
  writeFileSync(join(dir, "omnipatrol.yaml"), stringify(raw));
  return loadConfig(join(dir, "omnipatrol.yaml"));
}

test("the example leaves tracepatrol and contextpatrol off", async () => {
  const cfg = loadConfig(EXAMPLE);
  expect(cfg.tracepatrol).toBeNull();
  expect(cfg.contextpatrol).toBeNull();
  expect(cfg.codexReview.bot_login).toBe("chatgpt-codex-connector[bot]");
});

test("a tracepatrol section is on by its presence and keeps the defaults", async () => {
  const cfg = load((raw) => {
    raw.tracepatrol = { endpoint: "http://127.0.0.1:4318", query_url: "http://127.0.0.1:3202/mcp" };
  });
  expect(cfg.tracepatrol).toMatchObject({
    endpoint: "http://127.0.0.1:4318",
    query_url: "http://127.0.0.1:3202/mcp",
    secret_env: "PATROL_TRACEPATROL_TOKEN",
    max_tokens: 1500,
  });
});

test("unknown integration keys are refused", async () => {
  expect(() =>
    load((raw) => {
      raw.tracepatrol = { endpoint: "http://127.0.0.1:4318", query_url: "http://127.0.0.1:3202/mcp", public_key: "pk" };
    }),
  ).toThrow(/public_key/);
  expect(() =>
    load((raw) => {
      raw.tracepatrol = {
        endpoint: "http://127.0.0.1:4318",
        query_url: "http://127.0.0.1:3202/mcp",
        operator_bank: "operator",
      };
    }),
  ).toThrow(/operator_bank/);
  expect(() =>
    load((raw) => {
      raw.tracepatrol = {
        endpoint: "http://127.0.0.1:4318",
        query_url: "http://127.0.0.1:3202/mcp",
        web_url: "https://trace.example",
      };
    }),
  ).toThrow(/web_url/);
});

test("a repository may name its own tracepatrol endpoints; only owner/repo keys and known fields", async () => {
  const cfg = load((raw) => {
    raw.tracepatrol = {
      endpoint: "http://127.0.0.1:4318",
      query_url: "http://127.0.0.1:3202/mcp",
      repositories: { "equipe/web": { secret_env: "PATROL_OTEL_TOKEN_REPO" } },
    };
  });
  expect(cfg.tracepatrol?.repositories).toEqual({ "equipe/web": { secret_env: "PATROL_OTEL_TOKEN_REPO" } });
  expect(() =>
    load((raw) => {
      raw.tracepatrol = {
        endpoint: "http://127.0.0.1:4318",
        query_url: "http://127.0.0.1:3202/mcp",
        repositories: { web: {} },
      };
    }),
  ).toThrow();
  expect(() =>
    load((raw) => {
      raw.tracepatrol = {
        endpoint: "http://127.0.0.1:4318",
        query_url: "http://127.0.0.1:3202/mcp",
        repositories: { "equipe/web": { url: "http://127.0.0.1:1" } },
      };
    }),
  ).toThrow();
});
