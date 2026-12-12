import { DisabledRuntime } from "../runtime/disabled.ts";
import type { AgentRuntime } from "../runtime/types.ts";
import { OpenShellRuntime, type Runner } from "./runtime.ts";

export function openRuntime(options: {
  enabled: boolean;
  image?: string;
  policy?: string;
  gateway?: string | null;
  run?: Runner;
}): AgentRuntime {
  if (!options.enabled) return new DisabledRuntime();
  if (!options.image || !options.policy) throw new Error("runtime is enabled but image or policy is missing");
  return new OpenShellRuntime(options.image, options.policy, options.gateway ?? null, options.run);
}
