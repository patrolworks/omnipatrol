/** The store's Postgres door: positional parameters, one transaction per call, and epoch seconds at the edge. */

import { AsyncLocalStorage } from "node:async_hooks";
import { SQL } from "bun";

/** The three statements the store runs, against the pool or against the transaction in hand. */
export type Querier = {
  get<T>(text: string, ...params: unknown[]): Promise<T | null>;
  all<T>(text: string, ...params: unknown[]): Promise<T[]>;
  /** How many rows the statement changed; a write without `returning` answers zero. */
  run(text: string, ...params: unknown[]): Promise<number>;
};

/** `?` placeholders, numbered for Postgres: the statements stay the ones the store always ran. */
export function numbered(text: string): string {
  let index = 0;
  return text.replace(/\?/g, () => `$${++index}`);
}

export function querierOf(client: SQL): Querier {
  return {
    async get<T>(text: string, ...params: unknown[]): Promise<T | null> {
      const rows = (await client.unsafe(numbered(text), params)) as T[];
      return rows[0] ?? null;
    },
    async all<T>(text: string, ...params: unknown[]): Promise<T[]> {
      return (await client.unsafe(numbered(text), params)) as T[];
    },
    async run(text: string, ...params: unknown[]): Promise<number> {
      const rows = await client.unsafe(numbered(text), params);
      return rows.length;
    },
  };
}

/** An instant the application counts in seconds, as Postgres stores it. */
export const date = (seconds: number): Date => new Date(seconds * 1000);

export function seconds(value: unknown): number {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === "number") return value;
  if (value == null) return 0;
  const parsed = new Date(String(value)).getTime();
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

/** A jsonb column as the JSON text its readers parse, whether the driver handed back text or a value. */
export function jsonText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return JSON.stringify(value);
}

export function nullableSeconds(value: unknown): number | null {
  return value == null ? null : seconds(value);
}

/** One Bun `SQL` pool, and the transaction the current call is inside. */
export class Db {
  readonly sql: SQL;
  private readonly transactions = new AsyncLocalStorage<Querier>();
  private readonly root: Querier;

  constructor(url: string) {
    this.sql = new SQL(url, { max: 8 });
    this.root = querierOf(this.sql);
  }

  get q(): Querier {
    return this.transactions.getStore() ?? this.root;
  }

  /** One transaction; a call inside another one joins it instead of opening a second. */
  async tx<T>(body: () => Promise<T>, isolation: "read committed" | "repeatable read" = "read committed"): Promise<T> {
    if (this.transactions.getStore()) return body();
    return this.sql.begin(async (client) => {
      const querier = querierOf(client as SQL);
      if (isolation === "repeatable read") await querier.run("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      return this.transactions.run(querier, body);
    });
  }

  async close(): Promise<void> {
    await this.sql.end();
  }
}
