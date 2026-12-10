/**
 * Schema migrations, ported one-to-one from db.py (versions 1 to 7). The version lives in
 * PRAGMA user_version, so a finance.db written by the Python app is already at the right version
 * and opens as is. Do not edit an existing migration; add a new one.
 */
import {
  COMMISSION_SUBCATEGORY, DEFAULT_BANKS, DEFAULT_BUDGET, DEFAULT_CATEGORIES, DEFAULT_PAYCHECK,
  INCOME_CATEGORY, SAVINGS_CATEGORIES,
} from "../config/defaults";
import { scalar, type Row, type Storage } from "../storage/types";

export interface MigrationContext {
  /** Today as yyyy-mm-dd. Seeds the current month's budget and paychecks; injectable for tests. */
  today: string;
}
export type Migration = (tx: Storage, ctx: MigrationContext) => Promise<void>;

/** Version 1: the original schema (databases created before migrations existed report user_version 0). */
export const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS categories (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    name      TEXT NOT NULL UNIQUE,
    kind      TEXT NOT NULL DEFAULT 'expense' CHECK (kind IN ('expense','income')),
    active    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS transactions (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    date           TEXT NOT NULL,              -- ISO yyyy-mm-dd
    description    TEXT NOT NULL,
    amount         REAL NOT NULL,              -- positive = money spent / negative = refund
    kind           TEXT NOT NULL DEFAULT 'expense' CHECK (kind IN ('expense','income')),
    account        TEXT DEFAULT '',            -- legacy, superseded by bank
    category       TEXT,                       -- NULL until categorized
    cat_source     TEXT,                       -- 'ml' | 'llm' | 'manual' | 'import' | 'rule'
    cat_confidence REAL,
    needs_review   INTEGER NOT NULL DEFAULT 0,
    import_batch   TEXT,
    created_at     TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_tx_cat ON transactions(category);

-- Budgets can change month to month: one row per (month, category).
CREATE TABLE IF NOT EXISTS budgets (
    month     TEXT NOT NULL,                   -- yyyy-mm
    category  TEXT NOT NULL,
    amount    REAL NOT NULL,
    PRIMARY KEY (month, category)
);

CREATE TABLE IF NOT EXISTS dedupe_decisions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    new_desc     TEXT, new_date TEXT, new_amount REAL,
    existing_id  INTEGER,
    decision     TEXT,                         -- 'skip' | 'import'
    decided_at   TEXT DEFAULT CURRENT_TIMESTAMP
);
`;

async function columns(s: Storage, table: string): Promise<Set<string>> {
  const rows = await s.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return new Set(rows.map((r) => r.name));
}

async function addColumn(s: Storage, table: string, col: string, ddl: string): Promise<void> {
  if (!(await columns(s, table)).has(col)) await s.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

const migrateV1: Migration = async (tx) => {
  await tx.exec(SCHEMA_V1);
};

/** Banks, budget categories with is_savings, shared expenses, paychecks. */
const migrateV2: Migration = async (tx, { today }) => {
  await addColumn(tx, "categories", "is_savings", "INTEGER NOT NULL DEFAULT 0");
  await addColumn(tx, "categories", "sort_order", "INTEGER NOT NULL DEFAULT 1000");
  await addColumn(tx, "transactions", "bank", "TEXT");
  await addColumn(tx, "transactions", "shared", "INTEGER NOT NULL DEFAULT 0");
  await addColumn(tx, "transactions", "shared_settled", "INTEGER NOT NULL DEFAULT 0");
  await addColumn(tx, "transactions", "shared_settled_date", "TEXT");
  await addColumn(tx, "dedupe_decisions", "new_bank", "TEXT");
  await tx.exec("CREATE INDEX IF NOT EXISTS idx_tx_bank ON transactions(bank)");
  await tx.exec("CREATE INDEX IF NOT EXISTS idx_tx_shared ON transactions(shared)");
  await tx.exec(`CREATE TABLE IF NOT EXISTS banks (
        name             TEXT PRIMARY KEY,
        sort_order       INTEGER NOT NULL DEFAULT 1000,
        mapping          TEXT NOT NULL DEFAULT '{}',   -- JSON: field -> CSV column
        charges_negative INTEGER NOT NULL DEFAULT 0
    )`);
  await tx.exec(`CREATE TABLE IF NOT EXISTS paychecks (
        month       TEXT NOT NULL,                     -- yyyy-mm
        period      TEXT NOT NULL CHECK (period IN ('mid','end')),
        category    TEXT NOT NULL,
        subcategory TEXT NOT NULL,
        amount      REAL NOT NULL,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (month, period, category, subcategory)
    )`);

  for (const [i, b] of DEFAULT_BANKS.entries()) {
    await tx.run(
      "INSERT OR IGNORE INTO banks(name, sort_order, mapping, charges_negative) VALUES(?,?,?,?)",
      [b.name, i, JSON.stringify(b.mapping), b.chargesNegative],
    );
  }
  // Old free-text account values that name one of the banks become the bank.
  const names = DEFAULT_BANKS.map((b) => b.name);
  await tx.run(
    `UPDATE transactions SET bank=UPPER(TRIM(account)) WHERE bank IS NULL AND UPPER(TRIM(account)) IN (${placeholders(names.length)})`,
    names,
  );

  for (const [i, name] of DEFAULT_CATEGORIES.entries()) {
    await tx.run(
      "INSERT INTO categories(name, kind, active, is_savings, sort_order) VALUES(?, 'expense', 1, ?, ?) " +
        "ON CONFLICT(name) DO UPDATE SET active=1, kind='expense', is_savings=excluded.is_savings, " +
        "sort_order=excluded.sort_order",
      [name, SAVINGS_CATEGORIES.includes(name) ? 1 : 0, i],
    );
  }

  const month = today.slice(0, 7);
  if (!(await tx.get("SELECT 1 FROM budgets WHERE month=?", [month]))) {
    for (const name of DEFAULT_CATEGORIES) {
      await tx.run("INSERT INTO budgets(month, category, amount) VALUES(?,?,?)", [month, name, DEFAULT_BUDGET[name] ?? 0]);
    }
  }
  if (!(await tx.get("SELECT 1 FROM paychecks"))) {
    for (const period of ["mid", "end"]) {
      // the commission paycheck is added by migrateV6
      for (const [i, [cat, sub, amt]] of DEFAULT_PAYCHECK.entries()) {
        await tx.run("INSERT INTO paychecks VALUES(?,?,?,?,?,?)", [month, period, cat, sub, amt, i]);
      }
    }
  }
};

/** App settings chosen in the UI (e.g. the LLM model). */
const migrateV3: Migration = async (tx) => {
  await tx.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)");
};

/** Partly shared transactions: shared_amount is the portion split with the roommate (NULL = the whole amount). */
const migrateV4: Migration = async (tx) => {
  await addColumn(tx, "transactions", "shared_amount", "REAL");
};

/** Commission: an Income/Commission line (0) right after Salary on every saved paycheck. */
const migrateV5: Migration = async (tx) => {
  const sub = COMMISSION_SUBCATEGORY;
  const rows = await tx.all<{ month: string; period: string; sort_order: number }>(
    "SELECT month, period, sort_order FROM paychecks WHERE category=? AND subcategory='Salary' " +
      "AND NOT EXISTS (SELECT 1 FROM paychecks p2 WHERE p2.month=paychecks.month AND p2.period=paychecks.period " +
      "AND p2.category=? AND p2.subcategory=?)",
    [INCOME_CATEGORY, INCOME_CATEGORY, sub],
  );
  for (const { month, period, sort_order: order } of rows) {
    await tx.run("UPDATE paychecks SET sort_order=sort_order+1 WHERE month=? AND period=? AND sort_order>?", [month, period, order]);
    await tx.run("INSERT INTO paychecks VALUES(?,?,?,?,0,?)", [month, period, INCOME_CATEGORY, sub, order + 1]);
  }
};

/** Third paycheck period 'commission' (widen the CHECK) with every line at 0 for each saved month. */
const migrateV6: Migration = async (tx) => {
  await tx.exec("ALTER TABLE paychecks RENAME TO paychecks_old");
  await tx.exec(`CREATE TABLE paychecks (
        month       TEXT NOT NULL,                     -- yyyy-mm
        period      TEXT NOT NULL CHECK (period IN ('mid','end','commission')),
        category    TEXT NOT NULL,
        subcategory TEXT NOT NULL,
        amount      REAL NOT NULL,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (month, period, category, subcategory)
    )`);
  await tx.exec("INSERT INTO paychecks SELECT * FROM paychecks_old");
  await tx.exec(
    "INSERT INTO paychecks SELECT month, 'commission', category, subcategory, 0, sort_order " +
      "FROM paychecks_old WHERE period='mid'",
  );
  await tx.exec("DROP TABLE paychecks_old");
};

/** Split State Taxes into SITW (the old Withholding amount), NYPFL and NY Disability (0 for saved paychecks). */
const migrateV7: Migration = async (tx) => {
  const rows = await tx.all<{ month: string; period: string; sort_order: number }>(
    "SELECT month, period, sort_order FROM paychecks WHERE category='State Taxes' AND subcategory='Withholding'",
  );
  for (const { month, period, sort_order: order } of rows) {
    await tx.run("UPDATE paychecks SET sort_order=sort_order+2 WHERE month=? AND period=? AND sort_order>?", [month, period, order]);
    await tx.run(
      "UPDATE paychecks SET subcategory='SITW' WHERE month=? AND period=? AND category='State Taxes' AND subcategory='Withholding'",
      [month, period],
    );
    for (const [i, sub] of (["NYPFL", "NY Disability"] as const).entries()) {
      await tx.run("INSERT OR IGNORE INTO paychecks VALUES(?,?,?,?,0,?)", [month, period, "State Taxes", sub, order + i + 1]);
    }
  }
};

/** v8 (after the Python app): the bank's own transaction id, so a re-sync from Plaid can never create duplicates. */
const migrateV8: Migration = async (tx) => {
  await addColumn(tx, "transactions", "external_id", "TEXT");
  await tx.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_external ON transactions(external_id) WHERE external_id IS NOT NULL");
};

/** Index + 1 is the version reached after running it. Versions 1-7 are the Python app's, v8 onward are new. */
export const MIGRATIONS: readonly Migration[] = [
  migrateV1, migrateV2, migrateV3, migrateV4, migrateV5, migrateV6, migrateV7, migrateV8,
];
export const SCHEMA_VERSION = MIGRATIONS.length;

export interface MigrateOptions {
  today?: string;
  /**
   * Called before upgrading a database that already has tables (not a fresh one), so the caller can
   * copy the file. The Python app wrote `<name>.pre-v<N>-backup.db`.
   */
  onBeforeUpgrade?: (info: { from: number; to: number }) => Promise<void>;
}

export function todayIso(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export async function schemaVersion(s: Storage): Promise<number> {
  return (await scalar<number>(s, "PRAGMA user_version")) ?? 0;
}

/** Create or upgrade the database. Each migration runs in its own transaction. Returns the versions moved between. */
export async function migrate(s: Storage, opts: MigrateOptions = {}): Promise<{ from: number; to: number }> {
  const ctx: MigrationContext = { today: opts.today ?? todayIso() };
  let version = await schemaVersion(s);
  const hasTables = !!(await s.get("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1"));
  if (version === 0 && hasTables) version = 1; // pre-migration database: already on the original schema
  if (version > SCHEMA_VERSION) {
    throw new Error(`Database is at schema v${version}, newer than this app (v${SCHEMA_VERSION}).`);
  }
  const from = version;
  if (version < SCHEMA_VERSION && hasTables) await opts.onBeforeUpgrade?.({ from: version, to: SCHEMA_VERSION });
  for (let v = version; v < SCHEMA_VERSION; v++) {
    const run = MIGRATIONS[v]!;
    await s.transaction(async (tx) => {
      await run(tx, ctx);
      await tx.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
  return { from, to: SCHEMA_VERSION };
}

export type { Row };
