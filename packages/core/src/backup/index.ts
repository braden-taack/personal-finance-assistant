/**
 * Backup and restore as one portable file.
 *
 * The file is plain JSON, so it works the same from the web app, Android and iPhone, and survives schema changes: rows are
 * stored by column name and restored by column intersection, like the legacy importer. Restoring REPLACES everything in the
 * target, in a single transaction, so a bad file leaves the existing data untouched.
 *
 * What is deliberately NOT in a backup: API keys, Plaid tokens and connections, the app-lock passphrase (those never leave
 * the secure store), the trained categorization model (it is rebuilt from your labels, and is megabytes), and settings that
 * belong to one device (server addresses, opt-in toggles). Restoring never turns anything on.
 */
import { SCHEMA_VERSION, schemaVersion } from "../db/migrations";
import { LEGACY_TABLES, type LegacyTable } from "../db/legacyImport";
import { getSetting } from "../repo";
import { scalar, type Row, type SqlValue, type Storage } from "../storage/types";

export const BACKUP_FORMAT = "finance-tracker-backup";
export const BACKUP_VERSION = 1;

/** Settings that travel with a backup. Everything else in `settings` is device-specific, derived or sensitive. */
export const BACKUP_SETTINGS = ["analyst_profile", "categorizer_engine", "ml_threshold", "llm_model", "llm_parallel"] as const;

type Tables = Record<LegacyTable, Row[]>;

export interface BackupFile {
  format: typeof BACKUP_FORMAT;
  version: number;
  /** The database schema the rows were written under. A newer one than this app understands is refused. */
  schemaVersion: number;
  exportedAt: string;
  tables: Tables;
  /** Row counts and the transaction total, checked again on restore to catch a truncated or edited file. */
  integrity: { counts: Record<LegacyTable, number>; transactionAmountTotal: number };
}

export interface BackupSummary {
  exportedAt: string;
  schemaVersion: number;
  counts: Record<LegacyTable, number>;
  transactions: { count: number; firstDate: string | null; lastDate: string | null; amountTotal: number };
}

const MAX_VARIABLES = 900; // some SQLite builds cap a statement at 999 bound variables
const quote = (id: string) => `"${id.replace(/"/g, '""')}"`;
const emptyCounts = () => Object.fromEntries(LEGACY_TABLES.map((t) => [t, 0])) as Record<LegacyTable, number>;
const totalOf = (rows: readonly Row[]) => Math.round(rows.reduce((a, r) => a + (Number(r.amount) || 0), 0) * 100) / 100;

/** Read the whole database into a backup. `now` is injectable for tests. */
export async function exportBackup(s: Storage, now: () => string = () => new Date().toISOString()): Promise<BackupFile> {
  const tables = {} as Tables;
  for (const t of LEGACY_TABLES) {
    if (t === "settings") {
      const rows: Row[] = [];
      for (const key of BACKUP_SETTINGS) {
        const value = await getSetting(s, key);
        if (value !== null) rows.push({ key, value });
      }
      tables.settings = rows;
    } else tables[t] = await s.all(`SELECT * FROM ${quote(t)} ORDER BY ${t === "transactions" || t === "categories" || t === "dedupe_decisions" ? "id" : "rowid"}`);
  }
  const counts = emptyCounts();
  for (const t of LEGACY_TABLES) counts[t] = tables[t].length;
  return { format: BACKUP_FORMAT, version: BACKUP_VERSION, schemaVersion: await schemaVersion(s), exportedAt: now(), tables, integrity: { counts, transactionAmountTotal: totalOf(tables.transactions) } };
}

/** A filename like finance-tracker-backup-2026-12-10.json. */
export const backupFilename = (isoNow: string) => `finance-tracker-backup-${isoNow.slice(0, 10)}.json`;

export const serializeBackup = (b: BackupFile): string => JSON.stringify(b);

/** Parse and validate a backup file. Throws a message a person can act on. */
export function parseBackup(text: string): BackupFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("That file isn't a Finance Tracker backup (it isn't valid JSON).");
  }
  const b = raw as Partial<BackupFile>;
  if (!b || typeof b !== "object" || b.format !== BACKUP_FORMAT) throw new Error("That file isn't a Finance Tracker backup.");
  if (typeof b.version !== "number" || b.version > BACKUP_VERSION) throw new Error("This backup was made by a newer version of the app. Update the app and try again.");
  if (typeof b.schemaVersion !== "number" || b.schemaVersion < 1) throw new Error("The backup has no valid schema version.");
  if (b.schemaVersion > SCHEMA_VERSION) throw new Error(`This backup uses database schema v${b.schemaVersion}, newer than this app's v${SCHEMA_VERSION}. Update the app and try again.`);
  if (!b.tables || !b.integrity) throw new Error("The backup is missing data (it may be cut short).");
  for (const t of LEGACY_TABLES) {
    const rows = (b.tables as Record<string, unknown>)[t];
    if (!Array.isArray(rows)) throw new Error(`The backup is missing its ${t} (it may be cut short).`);
    if (rows.length !== b.integrity.counts?.[t]) throw new Error(`The backup's ${t} don't match its own record count (${rows.length} found, ${b.integrity.counts?.[t]} expected). The file looks damaged or edited.`);
    for (const r of rows) if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error(`The backup has a malformed row in ${t}.`);
  }
  if (Math.abs(totalOf(b.tables.transactions) - b.integrity.transactionAmountTotal) > 0.005) throw new Error("The backup's transaction total doesn't match what it recorded. The file looks damaged or edited.");
  return b as BackupFile;
}

export function summarizeBackup(b: BackupFile): BackupSummary {
  const dates = b.tables.transactions.map((r) => String(r.date)).filter(Boolean).sort();
  return { exportedAt: b.exportedAt, schemaVersion: b.schemaVersion, counts: b.integrity.counts, transactions: { count: b.tables.transactions.length, firstDate: dates[0] ?? null, lastDate: dates.at(-1) ?? null, amountTotal: b.integrity.transactionAmountTotal } };
}

/** What is in the database now, in the same shape, so a person can compare before replacing it. */
export async function summarizeCurrent(s: Storage): Promise<BackupSummary> {
  const counts = emptyCounts();
  for (const t of LEGACY_TABLES) counts[t] = (await scalar<number>(s, `SELECT COUNT(*) FROM ${quote(t)}`)) ?? 0;
  const tx = (await s.get<{ first: string | null; last: string | null; total: number | null }>("SELECT MIN(date) AS first, MAX(date) AS last, SUM(amount) AS total FROM transactions"))!;
  return { exportedAt: "", schemaVersion: await schemaVersion(s), counts, transactions: { count: counts.transactions, firstDate: tx.first, lastDate: tx.last, amountTotal: Math.round((tx.total ?? 0) * 100) / 100 } };
}

/**
 * Replace everything in `s` with the backup. The database must already be at the current schema. All or nothing: any failure
 * rolls back and the existing data stays exactly as it was. Older backups (fewer columns) restore with the new columns left at
 * their defaults.
 */
export async function restoreBackup(s: Storage, file: BackupFile): Promise<BackupSummary> {
  const v = await schemaVersion(s);
  if (v !== SCHEMA_VERSION) throw new Error(`The database is at schema v${v}; open the app once so it can upgrade, then restore.`);
  await s.transaction(async (tx) => {
    for (const t of LEGACY_TABLES) {
      if (t === "settings") {
        for (const key of BACKUP_SETTINGS) await tx.run("DELETE FROM settings WHERE key=?", [key]); // only the keys a backup owns
      } else await tx.run(`DELETE FROM ${quote(t)}`);
    }
    for (const t of LEGACY_TABLES) {
      const known = new Set((await tx.all<{ name: string }>(`PRAGMA table_info(${quote(t)})`)).map((c) => c.name));
      const rows = file.tables[t].filter((r) => t !== "settings" || (BACKUP_SETTINGS as readonly string[]).includes(String(r.key)));
      if (!rows.length) continue;
      const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => known.has(c)); // columns this schema doesn't have are dropped
      if (!cols.length) continue;
      const chunk = Math.max(1, Math.floor(MAX_VARIABLES / cols.length));
      const one = `(${cols.map(() => "?").join(",")})`;
      for (let i = 0; i < rows.length; i += chunk) {
        const part = rows.slice(i, i + chunk);
        await tx.run(`INSERT INTO ${quote(t)} (${cols.map(quote).join(", ")}) VALUES ${part.map(() => one).join(",")}`, part.flatMap((r) => cols.map((c) => (r[c] ?? null) as SqlValue)));
      }
    }
    // read the result back: if anything didn't land, the whole restore is rolled back
    for (const t of LEGACY_TABLES) {
      const expected = t === "settings" ? file.tables.settings.filter((r) => (BACKUP_SETTINGS as readonly string[]).includes(String(r.key))).length : file.integrity.counts[t];
      const got = t === "settings" ? (await scalar<number>(tx, `SELECT COUNT(*) FROM settings WHERE key IN (${BACKUP_SETTINGS.map(() => "?").join(",")})`, [...BACKUP_SETTINGS])) ?? 0 : (await scalar<number>(tx, `SELECT COUNT(*) FROM ${quote(t)}`)) ?? 0;
      if (got !== expected) throw new Error(`Restore check failed for ${t}: ${got} stored, ${expected} expected.`);
    }
    const stored = (await scalar<number>(tx, "SELECT COALESCE(SUM(amount), 0) FROM transactions")) ?? 0;
    if (Math.abs(stored - file.integrity.transactionAmountTotal) > 0.01) throw new Error("Restore check failed: the transaction total doesn't match.");
  });
  return summarizeCurrent(s);
}
