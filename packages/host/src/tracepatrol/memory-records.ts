/**
 * Curated lessons leave as an OpenTelemetry GenAI memory span on `POST /v1/traces`:
 * `upsert_memory` with `gen_ai.memory.records` (tracepatrol contract, "Memory").
 * The scope (`service.namespace`) is also `gen_ai.memory.store.id`. Record tags are the strict recall tags.
 */

import { sha256Hex } from "@omnipatrol/kernel";
import { intAttr, type OtlpAttribute, stringAttr } from "./otlp.ts";
import { redact } from "./redact.ts";
import { type SessionMeta, sessionId } from "./session.ts";
import type { MemoryRecord } from "./types.ts";

const MAX_TEXT = 12_000;
const MAX_TAGS = 32;
const MAX_TAG = 128;
const SPAN_KIND_CLIENT = 3;

function hex(seed: string, length: number): string {
  return sha256Hex(new TextEncoder().encode(seed)).slice(0, length);
}

function nanos(iso: string): string {
  const millis = Date.parse(iso);
  return `${BigInt(Number.isFinite(millis) ? millis : Date.now()) * 1_000_000n}`;
}

/** Clean, bounded records; anything without an id or text is dropped and reported. */
export function cleanRecords(records: readonly MemoryRecord[], log: (message: string) => void): MemoryRecord[] {
  const out: MemoryRecord[] = [];
  for (const record of records) {
    const content = redact(record.content).trim().slice(0, MAX_TEXT);
    if (!record.id || record.id.length > 256 || !content) {
      log("memory retain skipped a record without a usable id or content");
      continue;
    }
    const tags = [...new Set(record.tags.map((tag) => tag.trim()).filter((tag) => tag && tag.length <= MAX_TAG))];
    out.push({
      id: record.id,
      content,
      context: redact(record.context).slice(0, 512) || "patrol",
      occurred_at: record.occurred_at,
      tags: tags.slice(0, MAX_TAGS),
      metadata: record.metadata,
    });
  }
  return out;
}

/** One `upsert_memory` span per record. Ids derive from the record id, so a resend replaces. */
export function memorySpans(
  scope: string,
  records: readonly MemoryRecord[],
  meta: SessionMeta = { instance: "local", epoch: "0" },
): Record<string, unknown>[] {
  return records.map((record) => {
    const end = nanos(record.occurred_at);
    const attributes: OtlpAttribute[] = [
      stringAttr("gen_ai.operation.name", "upsert_memory"),
      stringAttr("gen_ai.memory.store.id", scope),
      stringAttr("gen_ai.memory.record.id", record.id),
      intAttr("gen_ai.memory.record.count", 1),
      stringAttr(
        "gen_ai.memory.records",
        JSON.stringify([
          {
            id: record.id,
            content: record.content,
            metadata: {
              ...record.metadata,
              tags: record.tags,
              context: record.context,
              occurredAt: record.occurred_at,
            },
          },
        ]),
      ),
    ];
    const cardId = record.metadata.card_id;
    if (typeof cardId === "string" && cardId) {
      attributes.push(stringAttr("gen_ai.conversation.id", sessionId(meta, cardId)));
    }
    const { issue } = record.metadata;
    if (typeof issue === "string" && issue) attributes.push(stringAttr("patrol.issue", issue));
    return {
      traceId: hex(`memory:${record.id}`, 32),
      spanId: hex(`memory-span:${record.id}`, 16),
      name: "upsert_memory",
      kind: SPAN_KIND_CLIENT,
      startTimeUnixNano: end,
      endTimeUnixNano: end,
      status: { code: 1 },
      attributes,
    };
  });
}
