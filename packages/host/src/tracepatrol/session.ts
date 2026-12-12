/** A database's identity. The epoch changes when the file is created, so card keys can start over. */

export type SessionMeta = { instance: string; epoch: string };

/** `gen_ai.conversation.id`: one session per database, never the bare card key. */
export function sessionId(meta: SessionMeta, cardId: string): string {
  return `${meta.instance}-${meta.epoch}/${cardId}`;
}
