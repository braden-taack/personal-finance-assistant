/** Ported from smoke_test.py sections 1 (migration from the old schema) and 2 (fresh database + seeds). */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_BANKS, DEFAULT_BUDGET, DEFAULT_CATEGORIES, DEFAULT_PAYCHECK, SCHEMA_V1, SCHEMA_VERSION,
  migrate, schemaVersion, type Storage,
} from "../src";
import { createMemoryStorage } from "../src/testing";

const TODAY = "2026-10-15";
const THIS_MONTH = "2026-10";

async function fresh(): Promise<Storage> {
  const s = await createMemoryStorage();
  await migrate(s, { today: TODAY });
  return s;
}

describe("migration from the original (v0/v1) schema", () => {
  async function oldDb(): Promise<Storage> {
    const s = await createMemoryStorage();
    await s.exec(SCHEMA_V1); // exactly what pre-migration versions created; user_version stays 0
    await s.exec("INSERT INTO categories(name, kind) VALUES('Groceries','expense'), ('Dining','expense'), ('Pay','income')");
    const ins = "INSERT INTO transactions(date, description, amount, kind, account, category, cat_source) VALUES(?,?,?,?,?,?,?)";
    await s.run(ins, ["2026-01-05", "KROGER 0932", 40, "expense", "amex", "Groceries", "import"]);
    await s.run(ins, ["2026-01-06", "CHIPOTLE 2231", 12, "expense", "Visa", "Dining", "manual"]);
    await s.run(ins, ["2026-01-15", "PAYROLL", 2000, "income", "", "Pay", "import"]);
    await s.exec("INSERT INTO budgets VALUES('2026-01','Groceries',300)");
    return s;
  }

  it("upgrades to the current version, keeps every row, and is a no-op the second time", async () => {
    const s = await oldDb();
    expect(await schemaVersion(s)).toBe(0);
    const calls: Array<{ from: number; to: number }> = [];
    const r1 = await migrate(s, { today: TODAY, onBeforeUpgrade: async (i) => void calls.push(i) });
    const r2 = await migrate(s, { today: TODAY, onBeforeUpgrade: async (i) => void calls.push(i) });
    expect(SCHEMA_VERSION).toBe(8);
    expect(await schemaVersion(s)).toBe(8);
    expect(r1).toEqual({ from: 1, to: 8 });
    expect(r2).toEqual({ from: 8, to: 8 });
    expect(calls).toEqual([{ from: 1, to: 8 }]); // backup hook fires once, only for the real upgrade

    const tx = await s.all<{ description: string; bank: string | null; shared: number; shared_settled: number; category: string | null }>(
      "SELECT * FROM transactions ORDER BY id",
    );
    expect(tx).toHaveLength(3);
    const by = Object.fromEntries(tx.map((r) => [r.description, r]));
    expect(by["KROGER 0932"]!.bank).toBe("AMEX"); // legacy account that names a bank becomes the bank
    expect(by["CHIPOTLE 2231"]!.bank).toBeNull();
    expect(tx.every((r) => r.shared === 0 && r.shared_settled === 0)).toBe(true);
    expect(by["CHIPOTLE 2231"]!.category).toBe("Dining"); // legacy category kept
    expect((await s.all("SELECT amount FROM budgets WHERE month='2026-01'")).map((r) => r.amount)).toEqual([300]);
    const names = (await s.all<{ name: string }>("SELECT name FROM categories")).map((r) => r.name);
    for (const c of DEFAULT_CATEGORIES) expect(names).toContain(c);
    await s.close();
  });

  it("does not call the backup hook for a brand-new database", async () => {
    const s = await createMemoryStorage();
    let called = false;
    await migrate(s, { today: TODAY, onBeforeUpgrade: async () => void (called = true) });
    expect(called).toBe(false);
    await s.close();
  });

  it("refuses a database newer than the app", async () => {
    const s = await fresh();
    await s.exec("PRAGMA user_version = 99");
    await expect(migrate(s)).rejects.toThrow(/newer than this app/);
    await s.close();
  });
});

describe("fresh database and seeds", () => {
  it("seeds the 22 categories in order, savings flags, and the 4 banks", async () => {
    const s = await fresh();
    const cats = await s.all<{ name: string }>("SELECT name FROM categories WHERE active=1 AND kind='expense' ORDER BY sort_order, name");
    expect(cats.map((c) => c.name)).toEqual([...DEFAULT_CATEGORIES]);
    expect(DEFAULT_CATEGORIES).toHaveLength(22);
    const sav = await s.all<{ name: string }>("SELECT name FROM categories WHERE is_savings=1 ORDER BY sort_order");
    expect(sav.map((c) => c.name)).toEqual(["Investing", "Savings"]);
    const banks = await s.all<{ name: string; mapping: string; charges_negative: number }>("SELECT * FROM banks ORDER BY sort_order, name");
    expect(banks.map((b) => b.name)).toEqual(["FIDELITY", "C1", "AMEX", "DISCOVER"]);
    expect(JSON.parse(banks[1]!.mapping)).toEqual(DEFAULT_BANKS[1]!.mapping);
    expect(banks.map((b) => b.charges_negative)).toEqual([1, 0, 0, 0]);
    await s.close();
  });

  it("seeds this month's budget, totalling 5299.13", async () => {
    const s = await fresh();
    const rows = await s.all<{ amount: number }>("SELECT amount FROM budgets WHERE month=?", [THIS_MONTH]);
    expect(rows).toHaveLength(22);
    expect(rows.reduce((a, r) => a + r.amount, 0)).toBeCloseTo(5299.13, 2);
    expect(Object.values(DEFAULT_BUDGET).reduce((a, b) => a + b, 0)).toBeCloseTo(5299.13, 2);
    await s.close();
  });

  it("seeds mid, end and commission paychecks (commission all zero), with the split State Taxes lines", async () => {
    const s = await fresh();
    const periodLines = async (p: string) =>
      s.all<{ category: string; subcategory: string; amount: number; sort_order: number }>(
        "SELECT * FROM paychecks WHERE month=? AND period=? ORDER BY sort_order", [THIS_MONTH, p]);
    const mid = await periodLines("mid");
    const end = await periodLines("end");
    const com = await periodLines("commission");
    expect(mid).toHaveLength(DEFAULT_PAYCHECK.length);
    expect(end).toHaveLength(DEFAULT_PAYCHECK.length);
    expect(com).toHaveLength(mid.length);
    expect(com.every((l) => l.amount === 0)).toBe(true);
    for (const lines of [mid, end]) {
      const income = lines.filter((l) => l.category === "Income").reduce((a, l) => a + l.amount, 0);
      const ded = lines.filter((l) => l.category !== "Income" && l.category !== "Employer").reduce((a, l) => a + l.amount, 0);
      expect(income - ded).toBeCloseTo(2335.21, 2); // take-home
    }
    const state = Object.fromEntries(mid.filter((l) => l.category === "State Taxes").map((l) => [l.subcategory, l.amount]));
    expect(state).toEqual({ SITW: 188.24, NYPFL: 0, "NY Disability": 0 });
    await s.close();
  });
});

describe("v5 to v7 data migrations on saved paychecks", () => {
  /** Build a v4 database by hand, then let migrate() run v5..v7. */
  async function v4WithPaycheck(): Promise<Storage> {
    const s = await createMemoryStorage();
    await migrate(s, { today: TODAY });
    // rewind: rebuild paychecks as v2/v4 had them (no commission, State Taxes/Withholding, narrow CHECK)
    await s.exec("DROP TABLE paychecks");
    await s.exec(`CREATE TABLE paychecks (month TEXT NOT NULL, period TEXT NOT NULL CHECK (period IN ('mid','end')),
      category TEXT NOT NULL, subcategory TEXT NOT NULL, amount REAL NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (month, period, category, subcategory))`);
    const lines: Array<[string, string, number]> = [
      ["Income", "Salary", 1000], ["State Taxes", "Withholding", 50], ["Other", "HSA", 10],
    ];
    for (const period of ["mid", "end"]) {
      for (const [i, [c, sub, a]] of lines.entries()) await s.run("INSERT INTO paychecks VALUES(?,?,?,?,?,?)", ["2026-05", period, c, sub, a, i]);
    }
    await s.exec("PRAGMA user_version = 4");
    return s;
  }

  it("adds Commission after Salary, a commission period, and splits State Taxes", async () => {
    const s = await v4WithPaycheck();
    await migrate(s, { today: TODAY });
    const mid = await s.all<{ category: string; subcategory: string; amount: number; sort_order: number }>(
      "SELECT * FROM paychecks WHERE month='2026-05' AND period='mid' ORDER BY sort_order");
    expect(mid.map((l) => `${l.category}/${l.subcategory}`)).toEqual([
      "Income/Salary", "Income/Commission", "State Taxes/SITW", "State Taxes/NYPFL", "State Taxes/NY Disability", "Other/HSA",
    ]);
    expect(mid.map((l) => l.sort_order)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(mid.find((l) => l.subcategory === "SITW")!.amount).toBe(50); // old Withholding amount carried over
    const com = await s.all("SELECT * FROM paychecks WHERE month='2026-05' AND period='commission'");
    expect(com).toHaveLength(mid.length);
    expect(com.every((l) => l.amount === 0)).toBe(true);
    await s.close();
  });
});

describe("v8: external_id", () => {
  it("adds the column and allows many NULLs but never a duplicate id", async () => {
    const s = await fresh();
    await s.run("INSERT INTO transactions(date, description, amount) VALUES('2026-01-01','a',1)");
    await s.run("INSERT INTO transactions(date, description, amount) VALUES('2026-01-01','b',1)"); // two rows without an id are fine
    await s.run("INSERT INTO transactions(date, description, amount, external_id) VALUES('2026-01-01','c',1,'plaid-1')");
    await expect(s.run("INSERT INTO transactions(date, description, amount, external_id) VALUES('2026-01-02','d',2,'plaid-1')")).rejects.toThrow();
    await s.close();
  });
  it("upgrades a v7 database (as the Python app left it) without losing rows", async () => {
    const s = await createMemoryStorage();
    await migrate(s, { today: TODAY });
    await s.exec("DROP INDEX idx_tx_external; ALTER TABLE transactions DROP COLUMN external_id; PRAGMA user_version = 7");
    await s.run("INSERT INTO transactions(date, description, amount) VALUES('2026-01-01','old',5)");
    expect(await migrate(s)).toEqual({ from: 7, to: 8 });
    expect((await s.get("SELECT description, external_id FROM transactions"))).toEqual({ description: "old", external_id: null });
    await s.close();
  });
});
