import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { schemaVersion, SCHEMA_V1 } from "@ft/core";
import { backupPath, openDatabase } from "../src/openDatabase";
import { openNodeSqlite } from "../src/nodeSqliteStorage";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "ft-test-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("openDatabase", () => {
  it("creates a fresh file at the current version with no backup", async () => {
    const path = join(dir, "finance.db");
    const db = await openDatabase(path, { today: "2026-10-15" });
    expect(await schemaVersion(db)).toBe(7);
    await db.close();
    expect(existsSync(backupPath(path))).toBe(false);
  });

  it("backs up an existing old-schema file before upgrading it, once", async () => {
    const path = join(dir, "finance.db");
    const old = openNodeSqlite(path);
    await old.exec(SCHEMA_V1);
    await old.run("INSERT INTO transactions(date, description, amount) VALUES('2026-01-01','x',1)");
    await old.close();

    const db = await openDatabase(path);
    await db.close();
    expect(backupPath(path)).toMatch(/finance\.pre-v7-backup\.db$/);
    const bak = openNodeSqlite(backupPath(path), { readOnly: true });
    expect(await schemaVersion(bak)).toBe(0); // the backup is the pre-upgrade file
    expect(await bak.all("SELECT * FROM transactions")).toHaveLength(1);
    await bak.close();

    await (await openDatabase(path)).close(); // reopening an up-to-date file changes nothing
  });
});
