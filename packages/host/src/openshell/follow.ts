/** Read a growing file with the system `tail -F`. The OpenShell adapter uses the same flag inside the sandbox. */

export type TailProc = {
  stdout: ReadableStream<Uint8Array>;
  kill: () => void;
  exited: Promise<number>;
};

export type SpawnTail = (path: string, offset: number) => TailProc;

export function spawnTail(path: string, offset: number): TailProc {
  const proc = Bun.spawn(["tail", "-c", `+${offset + 1}`, "-F", path], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  return { stdout: proc.stdout, kill: () => proc.kill(), exited: proc.exited };
}

/** Complete JSON lines from `offset`, stopping when `isEnd` matches a parsed event. */
export async function readEventsUntilEnd(
  path: string,
  offset: number,
  isEnd: (event: Record<string, unknown>) => boolean,
  spawn: SpawnTail = spawnTail,
): Promise<Record<string, unknown>[]> {
  const proc = spawn(path, offset);
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  const events: Record<string, unknown>[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() === "") continue;
        const event = JSON.parse(line) as Record<string, unknown>;
        events.push(event);
        if (isEnd(event)) return events;
      }
    }
  } finally {
    reader.releaseLock();
    proc.kill();
    await proc.exited;
  }
  return events;
}
