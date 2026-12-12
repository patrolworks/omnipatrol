import { redact, type Store } from "@omnipatrol/host";

export async function executions(store: Store) {
  const now = Math.floor(Date.now() / 1000);
  return store.q.all(
    `SELECT id AS execution_id, card_id, stage, slot, harness, model, state,
    extract(epoch FROM started_at)::int AS started_at, extract(epoch FROM finished_at)::int AS finished_at,
    input_tokens, output_tokens
    FROM executions WHERE state NOT IN ('accepted', 'failed', 'cancelled') OR finished_at >= ?
    ORDER BY card_id, created_at`,
    new Date((now - 300) * 1000),
  );
}

function limitText(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return bytes.length <= 4096 ? text : new TextDecoder().decode(bytes.subarray(0, 4096), { stream: true });
}

type EventRow = { execution_id: string; seq: number; received_at: number; kind: string; payload: string };

/** A `jsonb` column as the JSON text the reader parses, whether the driver handed back text or a value. */
const payloadText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

function deltaText(payload: string): string | null {
  try {
    const value: unknown = JSON.parse(payload);
    if (!value || typeof value !== "object") return null;
    const event = (value as { assistantMessageEvent?: { delta?: unknown } }).assistantMessageEvent;
    return typeof event?.delta === "string" ? event.delta : null;
  } catch {
    return null;
  }
}

export async function events(store: Store, executionId: string, after: number, limit: number): Promise<EventRow[]> {
  const boundary = await store.q.get<{ seq: number }>(
    "SELECT COALESCE(MAX(seq), 0) AS seq FROM turn_events WHERE execution_id = ? AND seq <= ? AND event_kind != 'delta'",
    executionId,
    after,
  );
  const rows = await store.q.all<EventRow>(
    `SELECT execution_id, seq, extract(epoch FROM received_at)::int AS received_at, event_kind AS kind, payload
     FROM turn_events WHERE execution_id = ? AND seq > ? ORDER BY seq`,
    executionId,
    boundary?.seq ?? 0,
  );
  const execution = await store.q.get<{ state: string }>("SELECT state FROM executions WHERE id = ?", executionId);
  const finished = !execution || ["accepted", "failed", "cancelled"].includes(execution.state);
  const result: EventRow[] = [];
  let returned = 0;
  const append = (row: EventRow) => {
    if (row.seq > after) {
      result.push(row);
      returned += 1;
    }
  };
  let pending: EventRow | undefined;
  let text = "";
  let discarded = false;
  const flush = () => {
    if (pending) append({ ...pending, payload: discarded ? "[long content omitted]" : limitText(redact(text)) });
    pending = undefined;
    text = "";
    discarded = false;
  };
  for (const row of rows) {
    if (returned >= limit) break;
    const payload = payloadText(row.payload);
    if (row.kind === "delta") {
      const delta = deltaText(payload);
      if (delta !== null) {
        pending = row;
        if (!discarded) {
          text += delta;
          if (text.length > 65536) {
            text = "";
            discarded = true;
          }
        }
        continue;
      }
      flush();
      append({ ...row, payload: "[evento delta]" });
      continue;
    }
    flush();
    if (returned >= limit) break;
    append({ ...row, payload: limitText(redact(payload)) });
  }
  if (finished) flush();
  return result.slice(0, limit);
}

export function stream(
  openStore: () => Promise<Store>,
  signal: AbortSignal,
  cursor: Record<string, number> = {},
): Response {
  let timer: ReturnType<typeof setInterval> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let store: Store | undefined;
  let polling = false;
  const cursors = new Map(Object.entries(cursor));
  const encoder = new TextEncoder();
  const cleanup = () => {
    clearInterval(timer);
    clearInterval(heartbeat);
    void store?.close();
    store = undefined;
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      signal.addEventListener("abort", close, { once: true });
      const poll = async () => {
        if (polling) return;
        polling = true;
        try {
          if (!store) store = await openStore();
          const active = (await executions(store)) as { execution_id: string }[];
          controller.enqueue(encoder.encode(`event: executions\ndata: ${JSON.stringify(active)}\n\n`));
          for (const run of active) {
            const batch = await events(store, run.execution_id, cursors.get(run.execution_id) ?? 0, 500);
            for (const event of batch) {
              controller.enqueue(encoder.encode(`event: line\ndata: ${JSON.stringify(event)}\n\n`));
              cursors.set(run.execution_id, event.seq);
            }
          }
        } catch {
          await store?.close();
          store = undefined;
          controller.enqueue(encoder.encode("event: unavailable\ndata: {}\n\n"));
        } finally {
          polling = false;
        }
      };
      void poll();
      timer = setInterval(() => void poll(), 750);
      heartbeat = setInterval(() => controller.enqueue(encoder.encode(": heartbeat\n\n")), 15000);
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}
