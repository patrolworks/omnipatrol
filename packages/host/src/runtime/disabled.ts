import { type AgentRuntime, RuntimeRejected, type SandboxSpec, type TurnState } from "./types.ts";

const MESSAGE = "runtime is disabled";

/** Explicit off switch. Callers do not sprinkle `if (enabled)` around sandbox work. */
export class DisabledRuntime implements AgentRuntime {
  readonly enabled = false;

  create(_spec: SandboxSpec): Promise<void> {
    return refuse();
  }

  status(_name: string): Promise<never> {
    return refuse();
  }

  checkout(_name: string, _repo: string, _sha: string): Promise<string> {
    return refuse();
  }

  putFile(_name: string, _path: string, _data: Uint8Array): Promise<void> {
    return refuse();
  }

  getFile(_name: string, _path: string, _maxBytes: number): Promise<Uint8Array> {
    return refuse();
  }

  fileDigest(_name: string, _path: string): Promise<[number, string] | null> {
    return refuse();
  }

  startTurn(_name: string, _turnId: string, _argv: readonly string[], _deadlineS: number): Promise<void> {
    return refuse();
  }

  turnState(_name: string, _turnId: string): Promise<TurnState> {
    return refuse();
  }

  follow(_name: string, _path: string, _offset: number): AsyncIterable<Uint8Array> {
    const error = new RuntimeRejected(MESSAGE);
    return {
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(error),
          return: () => Promise.resolve({ done: true as const, value: undefined }),
        };
      },
    };
  }

  stopTurn(_name: string, _turnId: string): Promise<boolean> {
    return refuse();
  }

  delete(_name: string): Promise<void> {
    return refuse();
  }

  sandboxes(): Promise<[string, Record<string, string>][]> {
    return refuse();
  }
}

function refuse(): Promise<never> {
  return Promise.reject(new RuntimeRejected(MESSAGE));
}
