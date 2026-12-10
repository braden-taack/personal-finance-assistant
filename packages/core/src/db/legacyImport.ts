/**
 * One-time import of a Python-era finance.db into a Storage.
 *
 * The TypeScript schema is the same as db.py's (same tables, same user_version), so this is a table-by-table copy
 * that keeps ids, so references such as dedupe_decisions.existing_id stay valid. The caller opens the source (read
 * only, ideally a copy) and runs `migrate` on it first when it is below SCHEMA_VERSION.
 */
import { SCHEMA_VERSION, schemaVersion } from "./migrations";
import { scalar, type Row, type Storage } from "../storage/types";

/** Every table db.py creates, in copy order. */
export const LEGACY_TABLES = [
  "categories", "transactions", "budgets", "dedupe_decisions", "banks", "paychecks", "settings",
] as const;
export type LegacyTable = (typeof LEGACY_TABLES)[number];

export interface LegacyImportSummary {
  /** Rows copied per table. */
  copied: Record<LegacyTable, number>;
  /** Same figures read back from the target, for a before/after check. */
  verified: { transactions: number; amountTotal: number; budgets: number; paychecks: number };
}

export interface LegacyImportOptions {
  /** Wipe the target's existing data first. Without it, a target that already has transactions is refused. */
  replace?: boolean;
}

const quote = (id: string) => `"${id.replace(/"/g, '""')}"`;
/** Older SQLite builds (e.g. some Android) cap a statement at 999 bound variables. */
const MAX_VARIABLES = 900;

async function columnNames(s: Storage, table: string): Promise<string[]> {
  return (await s.all<{ name: string }>(`PRAGMA table_info(${quote(table)})`)).map((r) => r.name);
}

export async function importLegacyDb(
  source: Storage,
  target: Storage,
  opts: LegacyImportOptions = {},
): Promise<LegacyImportSummary> {
  const sv = await schemaVersion(source);
  if (sv !== SCHEMA_VERSION) {
    throw new Error(`Source database is at schema v${sv}; migrate it to v${SCHEMA_VERSION} before importing.`);
  }
  const tv = await schemaVersion(target);
  if (tv !== SCHEMA_VERSION) throw new Error(`Target database is at schema v${tv}; run migrate() on it first.`);

  const existing = (await scalar<number>(target, "SELECT COUNT(*) FROM transactions")) ?? 0;
  if (existing > 0 && !opts.replace) {
    throw new Error(`Target already has ${existing} transactions; refusing to overwrite without replace.`);
  }

  const copied = Object.fromEntries(LEGACY_TABLES.map((t) => [t, 0])) as Record<LegacyTable, number>;
  await target.transaction(async (tx) => {
    for (const table of LEGACY_TABLES) await tx.run(`DELETE FROM ${quote(table)}`); // also drops the seed rows
    for (const table of LEGACY_TABLES) {
      const srcCols = new Set(await columnNames(source, table));
      const cols = (await columnNames(tx, table)).filter((c) => srcCols.has(c));
      if (cols.length === 0) continue;
      const rows = await source.all(`SELECT ${cols.map(quote).join(", ")} FROM ${quote(table)}`);
      const one = `(${cols.map(() => "?").join(",")})`;
      const chunkSize = Math.max(1, Math.floor(MAX_VARIABLES / cols.length));
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize);
        await tx.run(
          `INSERT INTO ${quote(table)} (${cols.map(quote).join(", ")}) VALUES ${chunk.map(() => one).join(",")}`,
          chunk.flatMap((r: Row) => cols.map((c) => r[c] ?? null)),
        );
      }
      copied[table] = rows.length;
    }
  });

  const verified = {
    transactions: (await scalar<number>(target, "SELECT COUNT(*) FROM transactions")) ?? 0,
    amountTotal: (await scalar<number>(target, "SELECT COALESCE(SUM(amount), 0) FROM transactions")) ?? 0,
    budgets: (await scalar<number>(target, "SELECT COUNT(*) FROM budgets")) ?? 0,
    paychecks: (await scalar<number>(target, "SELECT COUNT(*) FROM paychecks")) ?? 0,
  };
  if (verified.transactions !== copied.transactions || verified.budgets !== copied.budgets || verified.paychecks !== copied.paychecks) {
    throw new Error(`Import verification failed: ${JSON.stringify({ copied, verified })}`);
  }
  return { copied, verified };
}
