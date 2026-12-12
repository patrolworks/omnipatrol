/** Disposable PostgreSQL stores for testing, isolating every test in its own database. */

import { testDatabase } from "../../../contract/database/testing.ts";
import { Db } from "../../host/src/store/db.ts";
import { Store } from "../../host/src/store/store.ts";

export type TestDatabase = Awaited<ReturnType<typeof testDatabase>>;

export type TestStore = {
  store: Store;
  url: string;
  close(): Promise<void>;
};

export type TestStoreOptions = {
  clock?: () => number;
  migrate?: boolean;
  instance?: string;
};

/** Open a `Store` against an existing disposable database URL. */
export function openStoreAt(url: string, clock?: () => number): Store {
  return new Store(new Db(url), clock);
}

/** Create an isolated disposable database, optionally migrate it, and return its handle. */
export async function openTestStore(opts: TestStoreOptions = {}): Promise<TestStore> {
  const database = await testDatabase();
  const store = openStoreAt(database.url, opts.clock);
  try {
    if (opts.migrate !== false) await store.migrate(opts.instance);
  } catch (error) {
    try {
      await store.close();
    } catch {
      /* ignore close errors after failed setup */
    }
    await database.drop();
    throw error;
  }
  return {
    store,
    url: database.url,
    async close() {
      try {
        await store.close();
      } catch {
        /* already closed */
      }
      await database.drop();
    },
  };
}

/** Run `use` against an isolated disposable database and drop it afterwards. */
export async function withTestStore<T>(
  use: (ctx: { store: Store; url: string }) => Promise<T>,
  opts: TestStoreOptions = {},
): Promise<T> {
  const handle = await openTestStore(opts);
  try {
    return await use({ store: handle.store, url: handle.url });
  } finally {
    await handle.close();
  }
}
