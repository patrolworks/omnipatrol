/** What the bridge needs from a sandbox. OpenShell is the first implementation; disabled is its own adapter. */

export const WORKDIR = "/sandbox/work";
export const IN_DIR = "/sandbox/patrol/in";
export const OUT_DIR = "/sandbox/patrol/out";
export const SKILLS_DIR = "/sandbox/patrol/skills";
export const RUN_DIR = "/sandbox/patrol/run";

export class RuntimeProblem extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeProblem";
  }
}

export class RuntimeDown extends RuntimeProblem {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeDown";
  }
}

export class RuntimeAmbiguous extends RuntimeProblem {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeAmbiguous";
  }
}

export class RuntimeRejected extends RuntimeProblem {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeRejected";
  }
}

export type SandboxSpec = {
  name: string;
  providers: readonly string[];
  labels?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string>>;
  /** Of this sandbox only; the runtime's own when absent. */
  image?: string;
  policy?: string;
};

export type TurnState = {
  state: "missing" | "running" | "exited";
  exit_code: number | null;
  timed_out: boolean;
  started: number | null;
  ended: number | null;
};

export function turnSeconds(state: TurnState): number | null {
  return state.started == null || state.ended == null ? null : state.ended - state.started;
}

export type SandboxPhase = "missing" | "provisioning" | "ready" | "failed";

export interface AgentRuntime {
  readonly enabled: boolean;
  create(spec: SandboxSpec): Promise<void>;
  status(name: string): Promise<SandboxPhase>;
  checkout(name: string, repo: string, sha: string): Promise<string>;
  checkoutBundle?(name: string, sha: string, data: Uint8Array): Promise<string>;
  putFile(name: string, path: string, data: Uint8Array): Promise<void>;
  getFile(name: string, path: string, maxBytes: number): Promise<Uint8Array>;
  fileDigest(name: string, path: string): Promise<[number, string] | null>;
  startTurn(name: string, turnId: string, argv: readonly string[], deadlineS: number): Promise<void>;
  turnState(name: string, turnId: string): Promise<TurnState>;
  follow(name: string, path: string, offset: number): AsyncIterable<Uint8Array>;
  stopTurn(name: string, turnId: string): Promise<boolean>;
  delete(name: string): Promise<void>;
  sandboxes(): Promise<[string, Record<string, string>][]>;
}
