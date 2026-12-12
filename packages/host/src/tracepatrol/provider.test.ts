import { expect, test } from "bun:test";
import { providerName } from "./provider.ts";

test("every harness and model of the example config has a provider", async () => {
  const table: [string, string, string][] = [
    ["pi", "kimi-k3.1-pro", "moonshot_ai"],
    ["claude", "claude-opus-5-5", "anthropic"],
    ["codex", "gpt-6.2-sol", "openai"],
    ["opencode", "opencode-go/deepseek-v4.1-flash", "deepseek"],
    ["codex", "o4-mini", "openai"],
    ["opencode", "deepseek-v4.1-flash", "deepseek"],
    ["pi", "llama-4", "ollama"],
    ["grok", "grok-4.7", "xai"],
    ["agy", "gemini-4-neon-medium", "google"],
    ["agy", "claude-opus-5-5-high", "google"],
    ["opencode", "gemini-4-neon-medium", "google"],
    ["opencode", "opencode-go/glm-5", "_OTHER"],
  ];
  for (const [harness, model, provider] of table) {
    expect(providerName(harness, model), `${harness} ${model}`).toBe(provider);
  }
});
