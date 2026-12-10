import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, SCHEMA_V1 } from "@ft/core";
import { runImport } from "../src/cli/importLegacy";
import { openNodeSqlite } from "../src/nodeSqliteStorage";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "ft-imp-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function makeLegacy(path: string, upgraded: boolean) {
  const db = openNodeSqlite(path);
  await db.exec(SCHEMA_V1);
  if (upgraded) await migrate(db, { today: "2026-03-10" });
  await db.run("INSERT INTO transactions(date, description, amount, category) VALUES('2026-03-02','COFFEE',4.5,'Restaurants')");
  await db.close();
}

describe("runImport (CLI core)", () => {
  it("imports a current-version file and leaves the source byte-for-byte unchanged", async () => {
    const src = join(dir, "finance-old.db");
    await makeLegacy(src, true);
    const before = readFileSync(src);
    const out = await runImport(src, join(dir, "new", "finance.db"), false);
    expect(out.copied.transactions).toBe(1);
    expect(out.sourceVersionBefore).toBe(7);
    expect(readFileSync(src).equals(before)).toBe(true);
  });

  it("upgrades an older source on a copy, then imports", async () => {
    const src = join(dir, "v0.db");
    await makeLegacy(src, false);
    const before = readFileSync(src);
    const out = await runImport(src, join(dir, "finance.db"), false);
    expect(out.sourceVersionBefore).toBe(1);
    expect(out.verified.transactions).toBe(1);
    expect(readFileSync(src).equals(before)).toBe(true); // still the old file
    const t = openNodeSqlite(join(dir, "finance.db"), { readOnly: true });
    expect(await t.all("SELECT bank, description FROM transactions")).toEqual([{ bank: null, description: "COFFEE" }]);
    await t.close();
  });

  it("refuses to import a file into itself or from a missing path", async () => {
    const src = join(dir, "f.db");
    await makeLegacy(src, true);
    await expect(runImport(src, src, false)).rejects.toThrow(/same file/);
    await expect(runImport(join(dir, "nope.db"), join(dir, "t.db"), false)).rejects.toThrow(/not found/);
  });

  it("will not overwrite a target that already has transactions without --replace", async () => {
    const src = join(dir, "f.db");
    await makeLegacy(src, true);
    const target = join(dir, "t.db");
    await runImport(src, target, false);
    await expect(runImport(src, target, false)).rejects.toThrow(/refusing to overwrite/);
    await expect(runImport(src, target, true)).resolves.toBeTruthy();
  });
});
