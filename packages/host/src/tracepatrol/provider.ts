/** `gen_ai.provider.name` of a configured harness and model. The first rule that matches wins. */

export function providerName(harness: string, model: string): string {
  // Antigravity can also offer a Claude model id. The call still goes through the Google session.
  if (harness === "agy" || model.startsWith("gemini-")) return "google";
  if (model.startsWith("claude-")) return "anthropic";
  if (model.startsWith("gpt-") || (harness === "codex" && model.startsWith("o"))) return "openai";
  if (model.startsWith("opencode-go/deepseek-") || model.startsWith("deepseek-")) return "deepseek";
  if (model.startsWith("kimi-")) return "moonshot_ai";
  // Pi only talks to the `patrol-ollama` provider.
  if (harness === "pi") return "ollama";
  if (harness === "grok" || model.startsWith("grok-")) return "xai";
  return "_OTHER";
}

/** What to record when the standard has no name for it: the model's vendor prefix, else the harness. */
export function rawProvider(harness: string, model: string): string {
  return model.includes("/") ? (model.split("/")[0] ?? harness) : harness;
}
