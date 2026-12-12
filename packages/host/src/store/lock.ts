/** The store lock: one Patrol writes to a database at a time, through an advisory lock. */

import { LockHeld } from "./rows.ts";

const LOCK = "patrol.store";

export async function acquireStoreLock(sql: import("bun").SQL): Promise<() => Promise<void>> {
  const connection = await sql.reserve();
  try {
    const rows = (await connection.unsafe("select pg_try_advisory_lock(hashtext($1)) as held", [LOCK])) as {
      held: boolean;
    }[];
    if (rows[0]?.held !== true) throw new LockHeld("another patrol process holds the store");
  } catch (error) {
    connection.release();
    throw error;
  }
  return async () => {
    try {
      await connection.unsafe("select pg_advisory_unlock(hashtext($1))", [LOCK]);
    } finally {
      connection.release();
    }
  };
}
