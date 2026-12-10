/**
 * In-memory SQLite for tests (sql.js, WebAssembly). Not for production use: the real adapters are
 * Node SQLite (server) and Expo SQLite (native).
 */
import initSqlJs, { type Database, type SqlValue as SqlJsValue } from "sql.js";
import type { Row, RunResult, SqlValue, Storage } from "../storage/types";

let sqlJs: ReturnType<typeof initSqlJs> | undefined;

/** Open a fresh, empty in-memory database. Pass `data` (a database file's bytes) to start from an existing one. */
export async function createMemoryStorage(data?: Uint8Array): Promise<Storage> {
  sqlJs ??= initSqlJs();
  const SQL = await sqlJs;
  return wrap(new SQL.Database(data), false);
}

function wrap(db: Database, inTx: boolean): Storage {
  const bind = (params?: readonly SqlValue[]) => (params ? ([...params] as SqlJsValue[]) : undefined);
  const self: Storage = {
    async exec(sql) {
      db.exec(sql);
    },
    async run(sql, params) {
      db.run(sql, bind(params));
      const meta = db.exec("SELECT changes(), last_insert_rowid()")[0]!.values[0]!;
      return { changes: Number(meta[0]), lastInsertId: Number(meta[1]) } satisfies RunResult;
    },
    async all<T extends Row = Row>(sql: string, params?: readonly SqlValue[]): Promise<T[]> {
      const stmt = db.prepare(sql);
      try {
        stmt.bind(bind(params));
        const out: T[] = [];
        while (stmt.step()) out.push(stmt.getAsObject() as T);
        return out;
      } finally {
        stmt.free();
      }
    },
    async get<T extends Row = Row>(sql: string, params?: readonly SqlValue[]): Promise<T | undefined> {
      return (await self.all<T>(sql, params))[0];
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
      if (!inTx) db.close();
    },
  };
  return self;
}
