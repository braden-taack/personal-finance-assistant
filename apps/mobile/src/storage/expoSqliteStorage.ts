/**
 * Storage adapter over expo-sqlite, for the native (Android) app. Not used on web, where the app talks to the local
 * server instead. Not covered by automated tests yet: it needs a device or emulator.
 */
import type { SQLiteDatabase } from "expo-sqlite";
import { openDatabaseAsync } from "expo-sqlite";
import type { Row, RunResult, SqlValue, Storage } from "@ft/core";

export async function openExpoSqlite(name = "app.db"): Promise<Storage> {
  const db = await openDatabaseAsync(name);
  await db.execAsync("PRAGMA foreign_keys = ON");
  return wrap(db, false);
}

function wrap(db: SQLiteDatabase, inTx: boolean): Storage {
  const self: Storage = {
    exec: (sql) => db.execAsync(sql),
    async run(sql, params = []) {
      const r = await db.runAsync(sql, [...params] as SqlValue[]);
      return { changes: r.changes, lastInsertId: r.lastInsertRowId } satisfies RunResult;
    },
    all: <T extends Row = Row>(sql: string, params: readonly SqlValue[] = []) =>
      db.getAllAsync<T>(sql, [...params] as SqlValue[]),
    async get<T extends Row = Row>(sql: string, params: readonly SqlValue[] = []): Promise<T | undefined> {
      return (await db.getFirstAsync<T>(sql, [...params] as SqlValue[])) ?? undefined;
    },
    async transaction<T>(fn: (tx: Storage) => Promise<T>) {
      if (inTx) throw new Error("Nested transactions are not supported");
      await db.execAsync("BEGIN");
      try {
        const out = await fn(wrap(db, true));
        await db.execAsync("COMMIT");
        return out;
      } catch (e) {
        await db.execAsync("ROLLBACK");
        throw e;
      }
    },
    async close() {
      if (!inTx) await db.closeAsync();
    },
  };
  return self;
}
