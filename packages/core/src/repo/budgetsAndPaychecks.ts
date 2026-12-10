/** budgets and paychecks (db.py "budgets" and "paychecks" sections). */
import {
  COMMISSION_SUBCATEGORY, EMPLOYER_CATEGORY, EMPLOYER_MATCH_SUBCATEGORY, INCOME_CATEGORY, RETIREMENT_SUBCATEGORY,
  TAX_CATEGORIES,
} from "../config/defaults";
import { roundPy2, sumPairwise } from "../text";
import type { SqlValue, Storage } from "../storage/types";
import type { BudgetRow, PaycheckLine, PaycheckTotals } from "./types";

// ---------- budgets ----------
export const setBudget = (s: Storage, month: string, category: string, amount: number) =>
  s.run(
    "INSERT INTO budgets(month, category, amount) VALUES(?,?,?) ON CONFLICT(month, category) DO UPDATE SET amount=excluded.amount",
    [month, category, amount],
  );

/** Make `amounts` the whole budget for `month` (categories not listed are removed). */
export async function replaceBudget(s: Storage, month: string, amounts: Record<string, number>): Promise<void> {
  await s.transaction(async (tx) => {
    await tx.run("DELETE FROM budgets WHERE month=?", [month]);
    for (const [cat, amt] of Object.entries(amounts)) await tx.run("INSERT INTO budgets(month, category, amount) VALUES(?,?,?)", [month, cat, Number(amt)]);
  });
}

export async function copyBudgetForward(s: Storage, from: string, to: string): Promise<number> {
  return (await s.run("INSERT OR IGNORE INTO budgets(month, category, amount) SELECT ?, category, amount FROM budgets WHERE month=?", [to, from])).changes;
}

export async function fetchBudgets(s: Storage, month?: string): Promise<BudgetRow[]> {
  let q = "SELECT * FROM budgets";
  const params: SqlValue[] = [];
  if (month) {
    q += " WHERE month=?";
    params.push(month);
  }
  q += " ORDER BY month DESC, category";
  return s.all<BudgetRow & Record<string, SqlValue>>(q, params);
}

/** Budget in force for `month`: that month's rows, else the most recent earlier month's. */
export async function effectiveBudget(s: Storage, month: string): Promise<BudgetRow[]> {
  const row = await s.get<{ m: string | null }>("SELECT MAX(month) AS m FROM budgets WHERE month<=?", [month]);
  return row?.m ? fetchBudgets(s, row.m) : [];
}

// ---------- paychecks ----------
export const fetchPaychecks = (s: Storage, month: string) =>
  s.all<PaycheckLine & Record<string, SqlValue>>("SELECT * FROM paychecks WHERE month=? ORDER BY period, sort_order", [month]);

/** Paychecks in force for `month`: that month's rows, else carried forward from the latest earlier month. */
export async function effectivePaychecks(s: Storage, month: string): Promise<PaycheckLine[]> {
  const row = await s.get<{ m: string | null }>("SELECT MAX(month) AS m FROM paychecks WHERE month<=?", [month]);
  if (!row?.m) return [];
  const lines = await fetchPaychecks(s, row.m);
  // the occasional commission check is not repeated month after month
  return row.m !== month ? lines.map((l) => (l.period === "commission" ? { ...l, amount: 0 } : l)) : lines;
}

export type PaycheckInput = Pick<PaycheckLine, "period" | "category" | "subcategory" | "amount">;

/** Replace `month`'s paycheck lines. Sort order is the position within each period, in the order given. */
export async function savePaychecks(s: Storage, month: string, lines: readonly PaycheckInput[]): Promise<void> {
  await s.transaction(async (tx) => {
    await tx.run("DELETE FROM paychecks WHERE month=?", [month]);
    const position = new Map<string, number>();
    for (const l of lines) {
      const i = position.get(l.period) ?? 0;
      position.set(l.period, i + 1);
      await tx.run("INSERT INTO paychecks VALUES(?,?,?,?,?,?)", [month, l.period, l.category, l.subcategory, Number(l.amount), i]);
    }
  });
}

/** Copy the regular (mid/end) paychecks; the commission paycheck is never copied, it starts at 0. */
export async function copyPaychecksForward(s: Storage, from: string, to: string): Promise<number> {
  let n = 0;
  await s.transaction(async (tx) => {
    n = (await tx.run(
      "INSERT OR IGNORE INTO paychecks SELECT ?, period, category, subcategory, amount, sort_order FROM paychecks WHERE month=? AND period<>'commission'",
      [to, from],
    )).changes;
    await tx.run(
      "INSERT OR IGNORE INTO paychecks SELECT ?, 'commission', category, subcategory, 0, sort_order FROM paychecks WHERE month=? AND period='mid'",
      [to, from],
    );
  });
  return n;
}

/** Break one paycheck's lines into gross / taxes / other deductions / 401k / employer match / take-home. */
export function paycheckTotals(lines: readonly Pick<PaycheckLine, "category" | "subcategory" | "amount">[]): PaycheckTotals {
  const sum = (pred: (l: (typeof lines)[number]) => boolean) => sumPairwise(lines.filter(pred).map((l) => Number(l.amount)));
  const isEmployer = (l: (typeof lines)[number]) => l.category === EMPLOYER_CATEGORY;
  const isIncome = (l: (typeof lines)[number]) => l.category === INCOME_CATEGORY;
  const isDeduction = (l: (typeof lines)[number]) => !isEmployer(l) && !isIncome(l);
  const isRetirement = (l: (typeof lines)[number]) => isDeduction(l) && l.subcategory === RETIREMENT_SUBCATEGORY;
  const isTax = (l: (typeof lines)[number]) => isDeduction(l) && TAX_CATEGORIES.includes(l.category);
  const gross = sum(isIncome);
  const totalDed = sum(isDeduction);
  return {
    gross,
    commission: sum((l) => isIncome(l) && l.subcategory === COMMISSION_SUBCATEGORY),
    taxes: sum(isTax),
    other: sum((l) => isDeduction(l) && !isTax(l) && !isRetirement(l)),
    retirement: sum(isRetirement),
    employer_match: sum((l) => isEmployer(l) && l.subcategory === EMPLOYER_MATCH_SUBCATEGORY),
    deductions: totalDed,
    take_home: roundPy2(gross - totalDed),
  };
}
