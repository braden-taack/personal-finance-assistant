/** Ported from smoke_test.py sections 2 (Net Leftover budgeted), 7 (Net Leftover actual) and 8 (shared expenses). */
import { beforeEach, describe, expect, it } from "vitest";
import {
  copyBudgetForward, copyPaychecksForward, fetchPaychecks, fetchTransactions, insertTransactions, migrate, reports,
  savePaychecks, setSettled, setShared, type Storage,
} from "../src";
import { createMemoryStorage } from "../src/testing";

const TODAY = "2026-10-15";
const THIS_MONTH = "2026-10";
let s: Storage;
beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: TODAY });
});
const spend = (month: string, rows: Array<[string, string, number, string, string?]>) =>
  insertTransactions(s, rows.map(([day, description, amount, category, bank]) => ({ date: `${month}-${day}`, bank: bank ?? "AMEX", description, amount, category, cat_source: "manual" })), "t");

describe("seeded month", () => {
  it("budgeted Net Leftover = 4670.42 - 5299.13, liquid saved 1000, 401k saved 4 x 968.98", async () => {
    const t = await reports.table1(s, [THIS_MONTH]);
    expect(t.budgeted.netLeftover).toBe(-628.71);
    expect(t.budgeted.liquidSaved).toBe(1000);
    expect(t.budgeted.k401Saved).toBe(3875.92);
    expect(t.actual).toEqual({ k401Saved: 3875.92, liquidSaved: 0, netLeftover: 4670.42 }); // nothing spent yet
  });

  it("carries the budget and paychecks forward to a month with nothing saved", async () => {
    expect((await reports.table1(s, ["2031-06"])).budgeted.netLeftover).toBe(-628.71);
  });

  it("paycheckSummary totals both regular paychecks", async () => {
    const p = await reports.paycheckSummary(s, [THIS_MONTH]);
    expect(p.take_home).toBe(4670.42);
    expect(p.gross).toBe(9228.34);
    expect(p.retirement).toBe(1937.96);
    expect(p.employer_match).toBe(1937.96);
  });
});

describe("Net Leftover (actual)", () => {
  const M = "2030-01";
  it("mirrors the sheet: 4670.42 - 3175.00 = 1495.42, liquid saved 1500", async () => {
    await copyBudgetForward(s, THIS_MONTH, M);
    // a commission check in the source month must not leak into the copy
    const src = (await fetchPaychecks(s, THIS_MONTH)).map((l) => (l.period === "commission" && l.subcategory === "Commission" ? { ...l, amount: 5000 } : l));
    await savePaychecks(s, THIS_MONTH, src);
    await copyPaychecksForward(s, THIS_MONTH, M);
    await savePaychecks(s, THIS_MONTH, src.map((l) => (l.period === "commission" ? { ...l, amount: 0 } : l)));
    await spend(M, [["05", "Rent payment", 1675, "Rent", "FIDELITY"], ["05", "Investing payment", 1000, "Investing", "FIDELITY"], ["05", "Savings payment", 500, "Savings", "FIDELITY"]]);

    const t = await reports.table1(s, [M]);
    expect(t.actual.netLeftover).toBe(1495.42);
    expect(t.actual.liquidSaved).toBe(1500);
    expect(t.budgeted.netLeftover).toBe(-628.71);
    const rows = await reports.summaryByCategory(s, [M]);
    const by = Object.fromEntries(rows.map((r) => [r.category, r]));
    expect(by.Total).toMatchObject({ budget: 5299.13, actual: 3175 });
    expect(by.Rent!.difference).toBe(0);
    expect(by.Investing!.difference).toBe(0);
    expect(by.Total!.difference).toBe(2124.13);
    expect(rows.slice(0, 3).map((r) => r.category)).toEqual(["Rent", "Utilities", "Groceries"]); // sheet order
  });

  it("appends spending without a budget line (Uncategorized, legacy names) in alphabetical order", async () => {
    await insertTransactions(s, [{ date: "2026-10-03", description: "mystery", amount: 20 }, { date: "2026-10-04", description: "old cat", amount: 5, category: "Zed Legacy" }, { date: "2026-10-04", description: "old cat 2", amount: 7, category: "Alpha Legacy" }], "t");
    const rows = await reports.summaryByCategory(s, [THIS_MONTH]);
    expect(rows.slice(-4).map((r) => r.category)).toEqual(["Alpha Legacy", "Uncategorized", "Zed Legacy", "Total"]);
    expect(rows.at(-1)!.actual).toBe(32);
  });
});

describe("shared expenses", () => {
  const M2 = "2030-02";
  async function seed() {
    await spend(M2, [["03", "COSTCO WHOLESALE", 100, "Groceries"], ["04", "KROGER 0932", 30, "Groceries", "C1"]]);
    const ids = Object.fromEntries((await fetchTransactions(s)).map((t) => [t.description, t.id]));
    return ids as Record<string, number>;
  }
  const grocActual = async () => (await reports.summaryByCategory(s, [M2])).find((r) => r.category === "Groceries")!.actual;

  it("counts only my share of shared rows, tracks what the roommate owes, and settles", async () => {
    const ids = await seed();
    expect(await grocActual()).toBe(130); // nothing auto-shared
    await setShared(s, [ids["COSTCO WHOLESALE"]!], true);
    expect(await grocActual()).toBe(80); // $100 shared counts $50

    let rt = await reports.roommateByCategory(s, M2);
    expect(rt.find((r) => r.category === "Groceries")).toEqual({ category: "Groceries", sharedTotal: 100, roommateOwes: 50, settled: 0, stillOwed: 50 });
    expect(rt.at(-1)).toMatchObject({ category: "Total", stillOwed: 50 });
    expect(await reports.stillOwed(s)).toBe(50);
    expect(await reports.requestMessage(s, M2)).toBe("Shared expenses for February 2030 (your 50% share):\n- Groceries: $50.00\nTotal: $50.00");

    expect(await setSettled(s, [ids["KROGER 0932"]!])).toBe(0); // non-shared rows can't be settled
    expect(await setSettled(s, [ids["COSTCO WHOLESALE"]!], true, "2030-02-20")).toBe(1);
    rt = await reports.roommateByCategory(s, M2);
    expect(rt.find((r) => r.category === "Groceries")).toMatchObject({ stillOwed: 0, settled: 50, roommateOwes: 50 }); // stays in the monthly history
    const items = await reports.itemized(s, M2);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ description: "COSTCO WHOLESALE", settled: true, settled_on: "2030-02-20", roommate: 50 });
    expect(await reports.stillOwed(s)).toBe(0);
    expect(await grocActual()).toBe(80); // settling doesn't change my share
    expect(await reports.requestMessage(s, M2)).toBe("Shared expenses for February 2030: nothing outstanding.");

    const yr = await reports.roommateByMonth(s, 2030, TODAY);
    const feb = yr.find((m) => m.month === M2)!;
    expect(feb).toMatchObject({ settled: 50, runningStillOwed: 0 });
    expect(yr).toHaveLength(12);
    expect((await reports.roommateYearBreakdown(s, 2030, TODAY)).map((r) => [r.month, r.category])).toEqual([[M2, "Groceries"]]);
  });

  it("partial shares and an unsettled balance carried into later months", async () => {
    await spend("2030-01", [["10", "DINNER", 90, "Restaurants"]]);
    await spend("2030-03", [["10", "LUNCH", 20, "Restaurants"]]);
    const ids = Object.fromEntries((await fetchTransactions(s)).map((t) => [t.description, t.id]));
    await setShared(s, [ids.DINNER!, ids.LUNCH!], true);
    await s.run("UPDATE transactions SET shared_amount=40 WHERE id=?", [ids.DINNER!]); // only $40 of the $90 is split
    expect((await reports.roommateByCategory(s, "2030-01")).at(-1)).toMatchObject({ sharedTotal: 40, roommateOwes: 20 });
    expect(await reports.stillOwed(s, "2030-03")).toBe(20);
    const yr = await reports.roommateByMonth(s, 2030, TODAY);
    expect(yr.map((m) => m.runningStillOwed).slice(0, 4)).toEqual([20, 20, 30, 30]);
    expect(await reports.requestMessage(s, "2030-03")).toBe("Shared expenses for March 2030 (your 50% share):\n- Restaurants: $10.00\nTotal: $10.00\n(Plus $20.00 still open from earlier months, $30.00 in all.)");
    expect([...(await reports.sharedMerchantHints(s))].sort()).toEqual(["dinner", "lunch"]);
  });
});

describe("sankey", () => {
  it("flows gross -> deductions/take-home -> categories, with leftover or shortfall", async () => {
    await spend("2030-01", [["05", "Rent payment", 1675, "Rent"]]);
    const sk = (await reports.sankey(s, 2030, TODAY))!;
    expect(sk.labels).toEqual(expect.arrayContaining(["Gross income", "Take-home", "Taxes", "401k", "Rent", "Leftover"]));
    expect(sk.gross).toBeGreaterThan(0);
    const flow = (a: string, b: string) => sk.value[sk.source.findIndex((x, i) => sk.labels[x] === a && sk.labels[sk.target[i]!] === b)];
    expect(flow("Take-home", "Rent")).toBe(1675);
    expect(flow("Gross income", "Take-home")).toBe(sk.value[sk.target.findIndex((t) => sk.labels[t] === "Take-home")]);
    // take-home splits exactly into spending + leftover
    const out = sk.source.reduce((a, src, i) => (sk.labels[src] === "Take-home" ? a + sk.value[i]! : a), 0);
    const inflow = sk.target.reduce((a, t, i) => (sk.labels[t] === "Take-home" ? a + sk.value[i]! : a), 0);
    expect(out).toBeCloseTo(inflow, 2);
  });

  it("shows a shortfall when spending exceeds take-home,", async () => {
    await spend("2030-01", [["05", "Big", 90000, "Travel"]]);
    expect((await reports.sankey(s, 2030, TODAY))!.labels).toContain("Shortfall (spent more than take-home)");
  });

  it("is null when there are no paychecks and no spending", async () => {
    await s.exec("DELETE FROM paychecks");
    expect(await reports.sankey(s, 2030, TODAY)).toBeNull();
  });
});
