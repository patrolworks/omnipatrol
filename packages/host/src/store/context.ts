import type { Querier } from "./db.ts";
import type { Artifact, Card, ExecField, Execution, FieldValue, OutboxOp } from "./rows.ts";

export interface StoreDb {
  /** The statements of the transaction in hand, or of the pool. */
  readonly q: Querier;
  now(): number;
  tx<T>(body: () => Promise<T>, isolation?: "read committed" | "repeatable read"): Promise<T>;
  getCard(cardId: string): Promise<Card | null>;
  putCard(item: Card): Promise<void>;
  getExecution(executionId: string): Promise<Execution>;
  active(): Promise<Execution[]>;
  activeFor(cardId: string): Promise<Execution[]>;
  setFields(executionId: string, fields: Partial<Record<ExecField, FieldValue>>): Promise<void>;
  insertOutbox(op: OutboxOp): Promise<void>;
  putArtifact(artifact: Artifact): Promise<void>;
}
