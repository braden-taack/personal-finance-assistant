import { beforeEach, describe, expect, it } from "vitest";
import { MemorySecretStore, SCHEMA_VERSION, analyst, backup, createService, fetchTransactions, insertTransactions, migrate, plaid, setSetting, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const TODAY = "2026-12-10";
const { exportBackup, parseBackup, restoreBackup, serializeBackup, summarizeBackup, summarizeCurrent, BACKUP_SETTINGS } = backup;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
let a: Storage;
let b: Storage;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const fresh = async () => { const s = await createMemoryStorage(); await migrate(s, { today: TODAY }); return s; };
const tx = (date: string, description: string, amount: number, o: R = {}) => ({ date, description, amount, bank: "AMEX", category: "Groceries", cat_source: "manual", ...o });
const dump = (s: Storage, table: string, order: string) => s.all(`SELECT * FROM ${table} ORDER BY ${order}`);

async function populate(s: Storage) {
  await insertTransactions(s, [
    tx("2026-11-03", "KROGER #1", 54.1), tx("2026-11-04", "DINNER", 80, { category: "Restaurants", shared: 1, shared_amount: 40, shared_settled: 1, shared_settled_date: "2026-11-20" }),
    tx("2026-12-01", "Café ñoño \"quoted\" 🎉", -12.5, { bank: null, category: null, cat_source: null, needs_review: 1 }), tx("2026-12-02", "FROM PLAID", 9.99, { external_id: "plaid-abc" }),
  ], "batch-1");
  await s.run("INSERT INTO dedupe_decisions(new_desc,new_date,new_amount,new_bank,existing_id,decision) VALUES('X','2026-11-03',54.1,'AMEX',1,'skip')");
  await s.run("INSERT INTO budgets VALUES('2027-01','Rent',1800)");
  await analyst.saveProfile(s, { age: 40, household: "single" });
  await setSetting(s, "llm_model", "qwen");
}

beforeEach(async () => { a = await fresh(); b = await fresh(); });

describe("export and restore", () => {
  it("round-trips every table exactly into a fresh database, keeping ids, ids from the bank and odd characters", async () => {
    await populate(a);
    const file = parseBackup(serializeBackup(await exportBackup(a)));
    const summary = await restoreBackup(b, file);
    for (const [t, order] of [["categories", "id"], ["transactions", "id"], ["budgets", "month, category"], ["dedupe_decisions", "id"], ["banks", "name"], ["paychecks", "month, period, sort_order"]] as const) {
      expect(await dump(b, t, order)).toEqual(await dump(a, t, order));
    }
    expect((await fetchTransactions(b)).find((t) => t.external_id === "plaid-abc")).toBeTruthy();
    expect((await fetchTransactions(b)).find((t) => t.description.includes("ñoño"))!.description).toBe("Café ñoño \"quoted\" 🎉");
    expect(await b.all("SELECT key, value FROM settings ORDER BY key")).toEqual(await a.all("SELECT key, value FROM settings WHERE key IN ('analyst_profile','llm_model') ORDER BY key"));
    expect(summary.transactions).toMatchObject({ count: 4, firstDate: "2026-11-03", lastDate: "2026-12-02" });
    // new rows continue after the highest restored id
    expect((await b.run("INSERT INTO transactions(date, description, amount) VALUES('2026-12-03','n',1)")).lastInsertId).toBe(5);
  });

  it("replaces whatever was there, and leaves other settings alone", async () => {
    await populate(a);
    await insertTransactions(b, [tx("2020-01-01", "OLD", 1)], "old");
    await setSetting(b, "llm_base_url", "http://192.168.1.20:1234/v1"); // device-specific: must survive a restore
    await restoreBackup(b, await exportBackup(a));
    const rows = await fetchTransactions(b);
    expect(rows).toHaveLength(4);
    expect(rows.some((t) => t.description === "OLD")).toBe(false);
    expect((await b.get("SELECT value FROM settings WHERE key='llm_base_url'"))!.value).toBe("http://192.168.1.20:1234/v1");
  });

  it("a large data set restores correctly in chunks", async () => {
    await insertTransactions(a, Array.from({ length: 2500 }, (_, i) => tx(`2026-0${(i % 9) + 1}-10`, `ROW ${i}`, i + 0.25)), "big");
    const file = await exportBackup(a);
    expect(file.tables.transactions).toHaveLength(2500);
    const s = await restoreBackup(b, parseBackup(serializeBackup(file)));
    expect(s.counts.transactions).toBe(2500);
    expect(s.transactions.amountTotal).toBe(file.integrity.transactionAmountTotal);
  });
});

describe("what a backup never contains", () => {
  it("leaves out keys, tokens, Plaid connections, the trained model and device settings", async () => {
    await populate(a);
    for (const [k, v] of [["ml_classifier", "{\"huge\":\"model\"}"], ["plaid_items", "[{\"itemId\":\"item-SECRET-1\"}]"], ["plaid_enabled", "1"], ["plaid_user_id", "uid-123"], ["decision_url", "http://decision.example"], ["decision_enabled", "1"], ["llm_base_url", "http://10.0.0.9:1234/v1"]] as const) await setSetting(a, k, v);
    const secrets = new MemorySecretStore();
    await secrets.set("plaid_secret", "TOP-SECRET-VALUE");
    await secrets.set("decision_api_key", "sk-live-999");
    const svc = createService(a, { today: () => TODAY, secrets });
    const { text, filename } = await svc.exportBackup();
    expect(filename).toMatch(/^finance-tracker-backup-\d{4}-\d{2}-\d{2}\.json$/);
    for (const forbidden of ["TOP-SECRET-VALUE", "sk-live-999", "item-SECRET-1", "uid-123", "decision.example", "10.0.0.9", "huge", "ml_classifier", "plaid_items", "plaid_enabled"]) expect(text).not.toContain(forbidden);
    const keys = parseBackup(text).tables.settings.map((r) => r.key).sort();
    expect(keys).toEqual(["analyst_profile", "llm_model"]);
    for (const k of keys) expect(BACKUP_SETTINGS).toContain(k);
    expect(plaid).toBeTruthy();
  });

  it("restoring never turns Plaid or the decision model on", async () => {
    await populate(a);
    await restoreBackup(b, await exportBackup(a));
    const svc = createService(b, { today: () => TODAY, plaid: true });
    expect(await svc.plaidStatus()).toMatchObject({ enabled: false, items: [] });
    expect((await svc.categorizerSettings()).decisionEnabled).toBe(false);
  });
});

describe("validation", () => {
  it("rejects files that aren't backups, are newer than the app, or are cut short", async () => {
    await populate(a);
    const good = serializeBackup(await exportBackup(a));
    expect(() => parseBackup("not json")).toThrow(/isn't a Finance Tracker backup/);
    expect(() => parseBackup(JSON.stringify({ hello: 1 }))).toThrow(/isn't a Finance Tracker backup/);
    expect(() => parseBackup(JSON.stringify({ ...JSON.parse(good), version: 99 }))).toThrow(/newer version of the app/);
    expect(() => parseBackup(JSON.stringify({ ...JSON.parse(good), schemaVersion: SCHEMA_VERSION + 1 }))).toThrow(/schema v9, newer/);
    expect(() => parseBackup(good.slice(0, good.length - 40))).toThrow(/valid JSON/);
    const noTables = JSON.parse(good);
    delete noTables.tables.budgets;
    expect(() => parseBackup(JSON.stringify(noTables))).toThrow(/missing its budgets/);
  });

  it("detects a file whose rows or amounts were changed after it was written", async () => {
    await populate(a);
    const f = JSON.parse(serializeBackup(await exportBackup(a)));
    const dropped = clone(f);
    dropped.tables.transactions.pop();
    expect(() => parseBackup(JSON.stringify(dropped))).toThrow(/don't match its own record count/);
    const edited = clone(f);
    edited.tables.transactions[0].amount += 100;
    expect(() => parseBackup(JSON.stringify(edited))).toThrow(/transaction total doesn't match/);
    expect(() => parseBackup(JSON.stringify({ ...f, tables: { ...f.tables, budgets: [123] }, integrity: { ...f.integrity, counts: { ...f.integrity.counts, budgets: 1 } } }))).toThrow(/malformed row in budgets/);
  });

  it("a failed restore changes nothing (all or nothing)", async () => {
    await populate(a);
    await insertTransactions(b, [tx("2026-01-01", "KEEP ME", 5)], "keep");
    const file = await exportBackup(a);
    const bad = clone(file);
    bad.tables.transactions[1]!.kind = "bogus"; // violates the kind CHECK mid-restore, after the old rows were deleted
    await expect(restoreBackup(b, bad)).rejects.toThrow();
    expect((await fetchTransactions(b)).map((t) => t.description)).toEqual(["KEEP ME"]);
    expect((await summarizeCurrent(b)).counts.transactions).toBe(1);
  });

  it("refuses to restore into a database that hasn't been upgraded", async () => {
    await populate(a);
    await b.exec("PRAGMA user_version = 7");
    await expect(restoreBackup(b, await exportBackup(a))).rejects.toThrow(/schema v7/);
  });
});

describe("older backups", () => {
  it("restores a v7-era file that lacks newer columns, leaving them at their defaults", async () => {
    await populate(a);
    const f = JSON.parse(serializeBackup(await exportBackup(a)));
    f.schemaVersion = 7;
    for (const r of f.tables.transactions) delete r.external_id;
    await restoreBackup(b, parseBackup(JSON.stringify(f)));
    const rows = await fetchTransactions(b);
    expect(rows).toHaveLength(4);
    expect(rows.every((t) => t.external_id === null)).toBe(true);
    // and a file with a column this schema has never heard of is still accepted (the extra column is dropped)
    const g = JSON.parse(serializeBackup(await exportBackup(a)));
    for (const r of g.tables.transactions) r.some_future_column = 1;
    await restoreBackup(await fresh(), parseBackup(JSON.stringify(g)));
  });
});

describe("through the service", () => {
  it("preview compares the file with the current data; restore replaces it, runs the safety hook first and clears the assistant", async () => {
    await populate(a);
    await insertTransactions(b, [tx("2026-02-02", "ONLY HERE", 7)], "x");
    const exported = await createService(a, { today: () => TODAY }).exportBackup();
    let hook = 0;
    const svc = createService(b, { today: () => TODAY, onBeforeImport: async () => void hook++ });
    const prev = await svc.previewBackup(exported.text);
    expect(prev.backup.transactions.count).toBe(4);
    expect(prev.current.transactions.count).toBe(1);
    expect(hook).toBe(0); // previewing changes nothing and takes no safety copy
    await expect(svc.previewBackup("{}")).rejects.toThrow(/isn't a Finance Tracker backup/);
    const out = await svc.restoreBackup(exported.text);
    expect(hook).toBe(1);
    expect(out.counts.transactions).toBe(4);
    expect((await svc.transactions()).total).toBe(4);
    expect((await svc.planningProfile()).profile.age).toBe(40);
    await expect(svc.restoreBackup("nope")).rejects.toThrow();
    expect(hook).toBe(1); // a bad file is rejected before the safety copy or any change
    expect(summarizeBackup(parseBackup(exported.text)).transactions.count).toBe(4);
  });
});
