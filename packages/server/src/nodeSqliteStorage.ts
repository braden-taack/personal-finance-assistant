/** Storage adapter over Node's built-in SQLite (node:sqlite, Node 22.13+). No native build step. */
import { DatabaseSync } from "node:sqlite";
import type { Row, RunResult, SqlValue, Storage } from "@ft/core";

export interface OpenOptions {
  readOnly?: boolean;
}

/** Open `path` (or ":memory:"). */
export function openNodeSqlite(path: string, opts: OpenOptions = {}): Storage {
  const db = new DatabaseSync(path, { readOnly: opts.readOnly ?? false });
  if (!opts.readOnly) db.exec("PRAGMA foreign_keys = ON");
  return wrap(db, false);
}

function wrap(db: DatabaseSync, inTx: boolean): Storage {
  const plain = <T extends Row>(r: unknown) => ({ ...(r as object) }) as T; // rows come back with a null prototype
  const self: Storage = {
    async exec(sql) {
      db.exec(sql);
    },
    async run(sql, params = []) {
      const r = db.prepare(sql).run(...(params as SqlValue[]));
      return { changes: Number(r.changes), lastInsertId: Number(r.lastInsertRowid) } satisfies RunResult;
    },
    async all<T extends Row = Row>(sql: string, params: readonly SqlValue[] = []): Promise<T[]> {
      return db.prepare(sql).all(...(params as SqlValue[])).map((r) => plain<T>(r));
    },
    async get<T extends Row = Row>(sql: string, params: readonly SqlValue[] = []): Promise<T | undefined> {
      const r = db.prepare(sql).get(...(params as SqlValue[]));
      return r === undefined ? undefined : plain<T>(r);
    },
    async transaction<T>(fn: (tx: Storage) => Promise<T>) {
      if (inTx) throw new Error("Nested transactions are not supported");
      db.exec("BEGIN");
      try {
        const out = await fn(wrap(db, true));
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async close() {
      if (!inTx && db.isOpen) db.close();
    },
  };
  return self;
}
