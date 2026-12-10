import { beforeEach, describe, expect, it } from "vitest";
import {
  addCategory, copyBudgetForward, copyPaychecksForward, deleteTransactions, effectiveAmount, effectiveBudget,
  effectivePaychecks, fetchBudgets, fetchExpenses, fetchLabeled, fetchPaychecks, fetchReviewQueue, fetchTransactions,
  getBank, getBanks, getCategories, getSetting, insertTransactions, migrate, paycheckTotals, renameCategory,
  replaceBudget, roommateAmount, savePaychecks, saveBank, savingsCategories, setBudget, setCategory, setSettled,
  setSetting, setShared, transactionMonths, updateTransactions, DEFAULT_CATEGORIES, type Storage,
} from "../src";
import { createMemoryStorage } from "../src/testing";

const THIS_MONTH = "2026-10";
let s: Storage;
beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: "2026-10-15" });
});

const tx = (o: Partial<Parameters<typeof insertTransactions>[1] extends Iterable<infer T> ? T : never> & { description: string }) => ({
  date: "2026-10-01", amount: 10, bank: "AMEX", category: "Groceries", cat_source: "manual", ...o,
});

describe("categories, settings, banks", () => {
  it("lists the seeded categories and savings flags; add/rename/settings/banks round-trip", async () => {
    expect(await getCategories(s)).toEqual([...DEFAULT_CATEGORIES]);
    expect(await savingsCategories(s)).toEqual(["Investing", "Savings"]);
    await addCategory(s, "  Roth IRA ", "expense", true);
    expect(await savingsCategories(s)).toEqual(["Investing", "Savings", "Roth IRA"]);
    await insertTransactions(s, [tx({ description: "x", category: "Rent" })], "b");
    await setBudget(s, "2026-10", "Rent", 1700);
    await renameCategory(s, "Rent", "Housing");
    expect((await fetchTransactions(s))[0]!.category).toBe("Housing");
    expect((await fetchBudgets(s, "2026-10")).find((b) => b.category === "Housing")!.amount).toBe(1700);

    expect(await getSetting(s, "llm_model")).toBeNull();
    expect(await getSetting(s, "llm_model", "dflt")).toBe("dflt");
    await setSetting(s, "llm_parallel", 2);
    await setSetting(s, "llm_parallel", 3);
    expect(await getSetting(s, "llm_parallel")).toBe("3");

    expect(await getBanks(s)).toEqual(["FIDELITY", "C1", "AMEX", "DISCOVER"]);
    await saveBank(s, " chase ", { date: "Date", description: "Desc", amount: "Amt", category: null, bank: "" }, true);
    expect(await getBank(s, "CHASE")).toEqual({ name: "CHASE", mapping: { date: "Date", description: "Desc", amount: "Amt" }, charges_negative: true });
    expect(await getBank(s, "NOPE")).toBeNull();
  });
});

describe("transactions", () => {
  it("inserts, fetches newest first within a range, and defaults flags", async () => {
    await insertTransactions(s, [tx({ description: "a", date: "2026-10-01" }), tx({ description: "b", date: "2026-10-05" }), tx({ description: "c", date: "2026-11-01" })], "b1");
    expect((await fetchTransactions(s)).map((t) => t.description)).toEqual(["c", "b", "a"]);
    expect((await fetchTransactions(s, { start: "2026-10-01", end: "2026-10-31" })).map((t) => t.description)).toEqual(["b", "a"]);
    const t = (await fetchTransactions(s))[0]!;
    expect(t).toMatchObject({ kind: "expense", shared: 0, shared_settled: 0, needs_review: 0, import_batch: "b1", shared_amount: null });
    expect(await transactionMonths(s)).toEqual(["2026-11", "2026-10"]);
  });

  it("excludes legacy income rows from expenses and computes share-adjusted effective amounts", async () => {
    await insertTransactions(s, [tx({ description: "PAYROLL", amount: 2000, kind: "income" }), tx({ description: "COSTCO", amount: 100, shared: 1 }), tx({ description: "SOLO", amount: 30 }), tx({ description: "PART", amount: 80, shared: 1, shared_amount: 40 })], "b");
    const ex = await fetchExpenses(s);
    expect(ex.map((e) => e.description).sort()).toEqual(["COSTCO", "PART", "SOLO"]);
    const by = Object.fromEntries(ex.map((e) => [e.description, e]));
    expect(by.COSTCO!.effective).toBe(50); // $100 shared counts $50
    expect(by.SOLO!.effective).toBe(30);
    expect(by.PART!.effective).toBe(60); // only $40 of $80 is shared: 80 - 40*0.5
    expect(roommateAmount(by.PART!)).toBe(20);
    expect(effectiveAmount({ amount: 12, shared: 0, shared_amount: 5 })).toBe(12);
    expect(by.COSTCO!.month).toBe("2026-10");
  });

  it("only manual/import labels are training data; review queue lists needs_review rows", async () => {
    await insertTransactions(s, [
      tx({ description: "manual", cat_source: "manual" }), tx({ description: "imp", cat_source: "import" }),
      tx({ description: "ml guess", cat_source: "ml" }), tx({ description: "llm guess", cat_source: "llm", needs_review: 1 }),
      tx({ description: "unlabeled", category: null, cat_source: null }), tx({ description: "pay", kind: "income", cat_source: "import" }),
    ], "b");
    expect((await fetchLabeled(s)).map((r) => r.description).sort()).toEqual(["imp", "manual"]);
    const q = await fetchReviewQueue(s);
    expect(q.map((r) => r.description)).toEqual(["llm guess"]);
    await setCategory(s, q[0]!.id, "Gas");
    expect(await fetchReviewQueue(s)).toHaveLength(0);
    expect((await fetchLabeled(s)).map((r) => r.description)).toContain("llm guess");
  });

  it("updateTransactions: validates fields, treats a category change as a manual label, handles sharing and settling", async () => {
    await insertTransactions(s, [tx({ description: "a", category: null, cat_source: null, needs_review: 1 }), tx({ description: "b" })], "b");
    const [a, b] = (await fetchTransactions(s)).sort((x, y) => x.id - y.id);
    await expect(updateTransactions(s, [a!.id], { bogus: 1 } as never)).rejects.toThrow(/Not editable/);

    await updateTransactions(s, [a!.id], { category: "Gas", amount: "12.5" });
    expect((await fetchTransactions(s)).find((t) => t.id === a!.id)).toMatchObject({ category: "Gas", cat_source: "manual", cat_confidence: 1, needs_review: 0, amount: 12.5 });
    await updateTransactions(s, [a!.id], { category: "" }); // clearing the category
    expect((await fetchTransactions(s)).find((t) => t.id === a!.id)).toMatchObject({ category: null, cat_source: null, cat_confidence: null });

    await updateTransactions(s, [b!.id], { shared: true, shared_amount: 4 }, "2026-10-20");
    await updateTransactions(s, [b!.id], { shared_settled: true }, "2026-10-20");
    expect((await fetchTransactions(s)).find((t) => t.id === b!.id)).toMatchObject({ shared: 1, shared_amount: 4, shared_settled: 1, shared_settled_date: "2026-10-20" });
    await updateTransactions(s, [b!.id], { shared: false }); // un-sharing clears everything
    expect((await fetchTransactions(s)).find((t) => t.id === b!.id)).toMatchObject({ shared: 0, shared_amount: null, shared_settled: 0, shared_settled_date: null });
    await updateTransactions(s, [a!.id], { shared_settled: true }); // not shared: settling is a no-op
    expect((await fetchTransactions(s)).find((t) => t.id === a!.id)!.shared_settled).toBe(0);
  });

  it("setShared / setSettled (smoke test section 8)", async () => {
    await insertTransactions(s, [tx({ description: "COSTCO", amount: 100 }), tx({ description: "KROGER", amount: 30 })], "b");
    const ids = Object.fromEntries((await fetchTransactions(s)).map((t) => [t.description, t.id]));
    await setShared(s, [ids.COSTCO!], true);
    expect(await setSettled(s, [ids.KROGER!])).toBe(0); // non-shared rows can't be settled
    expect(await setSettled(s, [ids.COSTCO!], true, "2030-02-20")).toBe(1);
    expect((await fetchTransactions(s)).find((t) => t.id === ids.COSTCO)).toMatchObject({ shared_settled: 1, shared_settled_date: "2030-02-20" });
    await setSettled(s, [ids.COSTCO!], false);
    expect((await fetchTransactions(s)).find((t) => t.id === ids.COSTCO)).toMatchObject({ shared_settled: 0, shared_settled_date: null });
    await setShared(s, [ids.COSTCO!], false);
    expect(await deleteTransactions(s, [ids.COSTCO!, ids.KROGER!])).toBe(2);
    expect(await fetchTransactions(s)).toHaveLength(0);
  });
});

describe("budgets", () => {
  it("replace, copy forward (without clobbering), and carry the latest earlier month", async () => {
    expect((await effectiveBudget(s, "2031-06")).reduce((a, b) => a + b.amount, 0)).toBeCloseTo(5299.13, 2); // carry-forward
    expect(await effectiveBudget(s, "2020-01")).toEqual([]);
    await replaceBudget(s, "2026-12", { Rent: 1000, Gas: 50 });
    expect((await fetchBudgets(s, "2026-12")).map((b) => [b.category, b.amount])).toEqual([["Gas", 50], ["Rent", 1000]]);
    expect(await copyBudgetForward(s, THIS_MONTH, "2030-01")).toBe(22);
    expect(await copyBudgetForward(s, THIS_MONTH, "2030-01")).toBe(0); // INSERT OR IGNORE
    await setBudget(s, "2030-01", "Rent", 1);
    expect((await fetchBudgets(s, "2030-01")).find((b) => b.category === "Rent")!.amount).toBe(1);
  });
});

describe("paychecks (smoke test section 7)", () => {
  const take = async (m: string, p: string) => paycheckTotals((await fetchPaychecks(s, m)).filter((l) => l.period === p)).take_home;

  it("totals a seeded paycheck: take-home 2335.21, taxes, 401k and employer match", async () => {
    const mid = (await fetchPaychecks(s, THIS_MONTH)).filter((l) => l.period === "mid");
    const t = paycheckTotals(mid);
    expect(t.gross).toBeCloseTo(4614.17, 2);
    expect(t.taxes).toBeCloseTo(468.37 + 243.46 + 56.94 + 188.24 + 126.35, 2);
    expect(t.retirement).toBeCloseTo(968.98, 2);
    expect(t.employer_match).toBeCloseTo(968.98, 2);
    expect(t.other).toBeCloseTo(23.85 + 160.42 + 34.8 + 7.55, 2);
    expect(t.take_home).toBe(2335.21);
  });

  it("copy forward skips commission amounts; carry-forward zeroes commission; save keeps per-period order", async () => {
    const src = (await fetchPaychecks(s, THIS_MONTH)).map((l) => (l.period === "commission" && l.subcategory === "Commission" ? { ...l, amount: 5000 } : l));
    await savePaychecks(s, THIS_MONTH, src);
    expect(await take(THIS_MONTH, "commission")).toBe(5000); // all other commission-check lines are 0
    expect(await copyPaychecksForward(s, THIS_MONTH, "2030-01")).toBe(2 * 15);
    const dst = await fetchPaychecks(s, "2030-01");
    expect(dst.filter((l) => l.period === "commission").every((l) => l.amount === 0)).toBe(true);
    expect(dst.filter((l) => l.period === "commission")).toHaveLength(15);
    expect(await take("2030-01", "mid")).toBe(2335.21);
    // a month with nothing saved carries forward with commission zeroed
    const carried = await effectivePaychecks(s, "2035-05");
    expect(carried.filter((l) => l.period === "commission").every((l) => l.amount === 0)).toBe(true);
    // the source month's own commission is kept when it is the month asked for
    expect((await effectivePaychecks(s, THIS_MONTH)).find((l) => l.period === "commission" && l.subcategory === "Commission")!.amount).toBe(5000);
    // sort order is the position within each period
    const mid = (await fetchPaychecks(s, THIS_MONTH)).filter((l) => l.period === "mid");
    expect(mid.map((l) => l.sort_order)).toEqual(mid.map((_, i) => i));
  });
});
