import {
  type Event,
  emptyUsage,
  type Harness,
  type Isolation,
  type Kind,
  type Quota,
  type ToolCall,
  type Usage,
} from "./types.ts";

const MESSAGE = "harness is disabled";

/** Explicit off switch for a slot that must not launch a CLI. */
export class DisabledHarness implements Harness {
  readonly name = "disabled";
  readonly providers = [];
  readonly isolation: Isolation = { projectInstructions: "possible", projectSkills: "possible" };

  argv(): string[] {
    throw new Error(MESSAGE);
  }

  files(): Record<string, Uint8Array> {
    throw new Error(MESSAGE);
  }

  kind(_event: Event): Kind {
    return "other";
  }

  finalText(): string | null {
    return null;
  }

  usage(): Usage {
    return emptyUsage();
  }

  toolCalls(): ToolCall[] {
    return [];
  }

  errorText(): string | null {
    return null;
  }

  quota(): Quota | null {
    return null;
  }
}
