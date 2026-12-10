import { describe, expect, it } from "vitest";
import { importLegacyDb, migrate, SCHEMA_V1, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const TODAY = "2026-10-15";

/** A populated "Python-era" database: the same v1 -> v7 path, plus rows of every kind. */
async function legacy(): Promise<Storage> {
  const s = await createMemoryStorage();
  await s.exec(SCHEMA_V1);
  await migrate(s, { today: "2026-03-10" });
  const ins =
    "INSERT INTO transactions(id, date, bank, description, amount, kind, category, cat_source, cat_confidence, needs_review, " +
    "import_batch, shared, shared_amount, shared_settled, shared_settled_date) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
  await s.run(ins, [41, "2026-03-02", "AMEX", "WHOLE FOODS #1", 54.1, "expense", "Groceries", "manual", 1, 0, "b1", 0, null, 0, null]);
  await s.run(ins, [57, "2026-03-05", "C1", "RENT SPLIT", 1675, "expense", "Rent", "import", 1, 0, "b1", 1, 800, 1, "2026-03-20"]);
  await s.run(ins, [99, "2026-03-09", "DISCOVER", "WEIRD VENDOR é'\"", -10.5, "expense", null, null, null, 1, "b2", 0, null, 0, null]);
  await s.run("INSERT INTO dedupe_decisions(new_desc,new_date,new_amount,existing_id,decision,new_bank) VALUES('X','2026-03-02',54.1,41,'skip','AMEX')");
  await s.run("INSERT INTO settings VALUES('llm_model','qwen3')");
  await s.run("INSERT INTO budgets VALUES('2026-02','Rent',1600)");
  await s.run("INSERT INTO categories(name, kind, active, is_savings, sort_order) VALUES('Roth IRA','expense',1,1,22)");
  return s;
}

async function dump(s: Storage, table: string, order: string) {
  return s.all(`SELECT * FROM ${table} ORDER BY ${order}`);
}

describe("importLegacyDb", () => {
  it("copies every table exactly, keeping ids, and replaces the target's seeds", async () => {
    const src = await legacy();
    const dst = await createMemoryStorage();
    await migrate(dst, { today: TODAY });
    const summary = await importLegacyDb(src, dst);

    expect(summary.copied.transactions).toBe(3);
    expect(summary.verified.transactions).toBe(3);
    expect(summary.verified.amountTotal).toBeCloseTo(54.1 + 1675 - 10.5, 6);
    expect(await dump(dst, "transactions", "id")).toEqual(await dump(src, "transactions", "id"));
    expect(await dump(dst, "categories", "id")).toEqual(await dump(src, "categories", "id"));
    expect(await dump(dst, "budgets", "month, category")).toEqual(await dump(src, "budgets", "month, category"));
    expect(await dump(dst, "paychecks", "month, period, sort_order")).toEqual(await dump(src, "paychecks", "month, period, sort_order"));
    expect(await dump(dst, "banks", "name")).toEqual(await dump(src, "banks", "name"));
    expect(await dump(dst, "settings", "key")).toEqual(await dump(src, "settings", "key"));
    expect(await dump(dst, "dedupe_decisions", "id")).toEqual(await dump(src, "dedupe_decisions", "id"));
    // the target's own seeded month (2026-10) is gone; only the source's months remain
    expect(await dst.all("SELECT 1 FROM budgets WHERE month='2026-10'")).toHaveLength(0);
    // new rows continue after the highest imported id
    const r = await dst.run("INSERT INTO transactions(date, description, amount) VALUES('2026-04-01','NEW',1)");
    expect(r.lastInsertId).toBe(100);
  });

  it("does not modify the source", async () => {
    const src = await legacy();
    const before = await dump(src, "transactions", "id");
    const dst = await createMemoryStorage();
    await migrate(dst, { today: TODAY });
    await importLegacyDb(src, dst);
    expect(await dump(src, "transactions", "id")).toEqual(before);
  });

  it("refuses a target that already has transactions unless replace is set", async () => {
    const src = await legacy();
    const dst = await createMemoryStorage();
    await migrate(dst, { today: TODAY });
    await importLegacyDb(src, dst);
    await expect(importLegacyDb(src, dst)).rejects.toThrow(/refusing to overwrite/);
    await expect(importLegacyDb(src, dst, { replace: true })).resolves.toBeTruthy();
    expect(await dst.all("SELECT id FROM transactions")).toHaveLength(3);
  });

  it("rolls back completely when a row cannot be copied", async () => {
    const src = await legacy();
    const dst = await createMemoryStorage();
    await migrate(dst, { today: TODAY });
    await dst.run("INSERT INTO transactions(date, description, amount) VALUES('2026-01-01','keep me',5)");
    await src.exec("PRAGMA writable_schema = 0");
    // make the source violate the target's CHECK constraint (kind)
    await src.exec("DROP TABLE transactions; CREATE TABLE transactions(id INTEGER, date TEXT, description TEXT, amount REAL, kind TEXT)");
    await src.run("INSERT INTO transactions VALUES(1,'2026-01-01','bad',1,'bogus')");
    await expect(importLegacyDb(src, dst, { replace: true })).rejects.toThrow();
    expect(await dst.all("SELECT description FROM transactions")).toEqual([{ description: "keep me" }]);
  });

  it("requires both databases to be at the current schema version", async () => {
    const old = await createMemoryStorage();
    await old.exec(SCHEMA_V1);
    const dst = await createMemoryStorage();
    await migrate(dst, { today: TODAY });
    await expect(importLegacyDb(old, dst)).rejects.toThrow(/migrate it/);
    const blank = await createMemoryStorage();
    await expect(importLegacyDb(await legacy(), blank)).rejects.toThrow(/run migrate/);
  });

  it("copies a large table in chunks", async () => {
    const src = await legacy();
    await src.transaction(async (tx) => {
      for (let i = 1000; i < 1650; i++) await tx.run("INSERT INTO transactions(id, date, description, amount) VALUES(?,?,?,?)", [i, "2026-03-01", `T${i}`, i]);
    });
    const dst = await createMemoryStorage();
    await migrate(dst, { today: TODAY });
    const out = await importLegacyDb(src, dst);
    expect(out.copied.transactions).toBe(653);
  });
});
