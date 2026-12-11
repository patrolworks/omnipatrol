import type { Querier } from "./db.ts";

export type Meta = { instance: string; epoch: string };

async function read(q: Querier, key: string): Promise<string | undefined> {
  return (await q.get<{ value: string }>("SELECT value FROM metas WHERE key = ?", key))?.value;
}

/** The instance and epoch written when this database was created. */
export async function readMeta(q: Querier): Promise<Meta> {
  const instance = await read(q, "instance");
  const epoch = await read(q, "epoch");
  if (instance === undefined || epoch === undefined) throw new Error("state has no meta");
  return { instance, epoch };
}

/** Writes instance and epoch on a new database. A database of another instance is refused. */
export async function ensureMeta(q: Querier, instance: string, nowSeconds: number): Promise<void> {
  if ((await read(q, "instance")) === undefined) {
    await q.run("INSERT INTO metas(key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", "instance", instance);
    await q.run(
      "INSERT INTO metas(key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING",
      "epoch",
      Math.floor(nowSeconds).toString(36),
    );
  }
  const stored = await read(q, "instance");
  if (stored !== instance) throw new Error(`state belongs to instance ${stored}, config says ${instance}`);
}
