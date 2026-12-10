/** Values SQLite can hold. Money is stored as REAL (same as the Python app) and rounded to cents in code. */
export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

export interface RunResult {
  /** Rows changed by the statement. */
  changes: number;
  /** rowid of the last inserted row (0 when the statement was not an insert). */
  lastInsertId: number;
}

/**
 * The only way core talks to a database. Adapters: Node SQLite (server), Expo SQLite (native),
 * and an in-memory SQLite for tests. Everything is async so every adapter can implement it.
 *
 * Placeholders are `?`. Booleans are stored as 0/1 integers, as in the Python schema.
 */
export interface Storage {
  /** Run one or more statements with no parameters (DDL, scripts). */
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqlValue[]): Promise<RunResult>;
  all<T extends Row = Row>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  get<T extends Row = Row>(sql: string, params?: readonly SqlValue[]): Promise<T | undefined>;
  /**
   * Run `fn` atomically: commit when it resolves, roll back when it throws.
   * `fn` receives a Storage bound to the transaction; nesting is not supported.
   */
  transaction<T>(fn: (tx: Storage) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Convenience: SELECT a single column from the first row. */
export async function scalar<T extends SqlValue = SqlValue>(
  s: Storage,
  sql: string,
  params?: readonly SqlValue[],
): Promise<T | undefined> {
  const row = await s.get(sql, params);
  if (!row) return undefined;
  const first = Object.values(row)[0];
  return first as T;
}
