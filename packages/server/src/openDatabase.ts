import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { migrate, SCHEMA_VERSION, type Storage } from "@ft/core";
import { openNodeSqlite } from "./nodeSqliteStorage";

/** `<dir>/<stem>.pre-v<N>-backup.db`, the name the Python app used. */
export function backupPath(dbPath: string, version = SCHEMA_VERSION): string {
  const stem = basename(dbPath, extname(dbPath));
  return join(dirname(dbPath), `${stem}.pre-v${version}-backup.db`);
}

/** Open the app database, creating or upgrading it. An existing database is copied to a backup before an upgrade. */
export async function openDatabase(dbPath: string, opts: { today?: string } = {}): Promise<Storage> {
  const path = resolve(dbPath);
  mkdirSync(dirname(path), { recursive: true });
  const db = openNodeSqlite(path);
  try {
    await migrate(db, {
      today: opts.today,
      onBeforeUpgrade: async () => {
        const backup = backupPath(path);
        if (!existsSync(backup)) await db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
      },
    });
  } catch (e) {
    await db.close();
    throw e;
  }
  return db;
}
