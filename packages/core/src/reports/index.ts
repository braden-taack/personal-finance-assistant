/**
 * Calculations behind the dashboard, paychecks and shared-expense pages. Port of reports.py.
 * All "actual" figures use the share-adjusted `effective` amount from fetchExpenses.
 */
import { PAYCHECK_PERIODS, SHARED_SPLIT } from "../config/defaults";
import { todayIso } from "../db/migrations";
import { monthBounds, monthsOfYear } from "../dates";
import {
  effectiveBudget, effectivePaychecks, fetchExpenses, getCategories, paycheckTotals, roommateAmount, savingsCategories,
  sharedPortion, type ExpenseRow, type PaycheckTotals,
} from "../repo";
import type { Storage } from "../storage/types";
import { cleanDescription, roundNumpy2, roundPy2, sumKahan, sumPairwise } from "../text";

export const TOTAL = "Total";
const UNCATEGORIZED = "Uncategorized";

/** Plain code-point ordering, as pandas sorts string group keys. */
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** `groupby(key).sum()`: Kahan sum per group, in row order, like pandas. */
function sumBy<T>(rows: readonly T[], key: (r: T) => string, value: (r: T) => number): Map<string, number> {
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    const g = groups.get(key(r));
    if (g) g.push(value(r));
    else groups.set(key(r), [value(r)]);
  }
  return new Map([...groups].map(([k, v]) => [k, sumKahan(v)]));
}

export async function expensesFor(s: Storage, months: readonly string[]): Promise<ExpenseRow[]> {
  if (!months.length) return [];
  const sorted = [...months].sort(byName);
  const rows = await fetchExpenses(s, { start: monthBounds(sorted[0]!)[0], end: monthBounds(sorted.at(-1)!)[1] });
  return rows.filter((t) => months.includes(t.month)).map((t) => ({ ...t, category: t.category ?? UNCATEGORIZED }));
}

/** Budget per category, summed over the months (each month uses the budget in force for it). */
export async function budgetByCategory(s: Storage, months: readonly string[]): Promise<Map<string, number>> {
  const parts: Array<{ category: string; amount: number }> = [];
  for (const m of months) parts.push(...(await effectiveBudget(s, m)));
  return sumBy(parts, (b) => b.category, (b) => b.amount);
}

/** Sum paycheckTotals over every paycheck (mid, end, commission) of every month, with carry-forward. */
export async function paycheckSummary(s: Storage, months: readonly string[]): Promise<PaycheckTotals> {
  const out: PaycheckTotals = { gross: 0, commission: 0, taxes: 0, other: 0, retirement: 0, employer_match: 0, deductions: 0, take_home: 0 };
  for (const m of months) {
    const lines = await effectivePaychecks(s, m);
    for (const period of PAYCHECK_PERIODS) {
      const p = lines.filter((l) => l.period === period);
      if (!p.length) continue;
      const t = paycheckTotals(p);
      for (const k of Object.keys(out) as (keyof PaycheckTotals)[]) out[k] += t[k];
    }
  }
  for (const k of Object.keys(out) as (keyof PaycheckTotals)[]) out[k] = roundPy2(out[k]);
  return out;
}

export interface SummaryRow {
  category: string;
  budget: number;
  actual: number;
  /** budget - actual */
  difference: number;
}

/**
 * Category | Budget | Actual | Difference, in sheet order, plus a Total row. Categories with spending but no budget
 * line (legacy names, Uncategorized) are appended so the total covers ALL spending.
 */
export async function summaryByCategory(s: Storage, months: readonly string[], tx?: readonly ExpenseRow[]): Promise<SummaryRow[]> {
  const expenses = tx ?? (await expensesFor(s, months));
  const budget = await budgetByCategory(s, months);
  const actual = sumBy(expenses, (t) => t.category ?? UNCATEGORIZED, (t) => t.effective);
  const order = await getCategories(s);
  for (const extra of [[...budget.keys()].sort(byName), [...actual.keys()].sort(byName)]) {
    for (const c of extra) if (!order.includes(c)) order.push(c);
  }
  const rows = order.map((category) => {
    const b = budget.get(category) ?? 0;
    const a = actual.get(category) ?? 0;
    return { category, budget: b, actual: a, difference: b - a };
  });
  const total = { category: TOTAL, budget: sumPairwise(rows.map((r) => r.budget)), actual: sumPairwise(rows.map((r) => r.actual)), difference: sumPairwise(rows.map((r) => r.difference)) };
  return [...rows, total].map((r) => ({ ...r, budget: roundNumpy2(r.budget), actual: roundNumpy2(r.actual), difference: roundNumpy2(r.difference) }));
}

export interface Table1Row {
  k401Saved: number;
  liquidSaved: number;
  netLeftover: number;
}

/**
 * Budgeted / Actual rows with 401k Saved, Liquid Saved and Net Leftover.
 * Net Leftover = take-home of all paychecks - budget/actual over ALL categories (incl. savings).
 * Liquid Saved = the is_savings categories. 401k Saved = employee 401K + employer match (same figure in both rows).
 */
export async function table1(s: Storage, months: readonly string[], summary?: readonly SummaryRow[]): Promise<{ budgeted: Table1Row; actual: Table1Row }> {
  const rows = summary ?? (await summaryByCategory(s, months));
  const pay = await paycheckSummary(s, months);
  const body = rows.filter((r) => r.category !== TOTAL);
  const savings = new Set(await savingsCategories(s));
  const saved = body.filter((r) => savings.has(r.category));
  const k401 = pay.retirement + pay.employer_match;
  const sum = (rs: readonly SummaryRow[], k: "budget" | "actual") => sumPairwise(rs.map((r) => r[k]));
  return {
    budgeted: { k401Saved: roundNumpy2(k401), liquidSaved: roundNumpy2(sum(saved, "budget")), netLeftover: roundNumpy2(pay.take_home - sum(body, "budget")) },
    actual: { k401Saved: roundNumpy2(k401), liquidSaved: roundNumpy2(sum(saved, "actual")), netLeftover: roundNumpy2(pay.take_home - sum(body, "actual")) },
  };
}

// ---------- shared expenses ----------
export interface SharedRow extends ExpenseRow {
  /** What the roommate owes for this row. */
  roommate: number;
  /** The part of the row that is split. */
  shared_total: number;
}

/** Shared transactions (all months when `months` is null). */
export async function sharedRows(s: Storage, months: readonly string[] | null = null): Promise<SharedRow[]> {
  const tx = months === null ? await fetchExpenses(s) : await expensesFor(s, months);
  return tx
    .filter((t) => t.shared === 1)
    .map((t) => ({ ...t, category: t.category ?? UNCATEGORIZED, roommate: roommateAmount(t), shared_total: sharedPortion(t) }));
}

export interface RoommateRow {
  category: string;
  sharedTotal: number;
  roommateOwes: number;
  settled: number;
  stillOwed: number;
}

/** Category | Shared total | Roommate owes | Settled | Still owed, plus a Total row. */
export async function roommateByCategory(s: Storage, month: string): Promise<RoommateRow[]> {
  const rows = await sharedRows(s, [month]);
  const cats = await getCategories(s);
  const present = [...new Set(rows.map((r) => r.category!))];
  const order = [...cats.filter((c) => present.includes(c)), ...present.filter((c) => !cats.includes(c)).sort(byName)];
  const body = order.map((category) => {
    const mine = rows.filter((r) => r.category === category);
    const sharedTotal = sumKahan(mine.map((r) => r.shared_total));
    const roommateOwes = sumKahan(mine.map((r) => r.roommate));
    const settled = sumKahan(mine.map((r) => (r.shared_settled === 1 ? r.roommate : 0)));
    return { category, sharedTotal, roommateOwes, settled, stillOwed: roommateOwes - settled };
  });
  const col = (k: "sharedTotal" | "roommateOwes" | "settled" | "stillOwed") => sumPairwise(body.map((r) => r[k]));
  const total = { category: TOTAL, sharedTotal: col("sharedTotal"), roommateOwes: col("roommateOwes"), settled: col("settled"), stillOwed: col("stillOwed") };
  return [...body, total].map((r) => ({ ...r, sharedTotal: roundNumpy2(r.sharedTotal), roommateOwes: roundNumpy2(r.roommateOwes), settled: roundNumpy2(r.settled), stillOwed: roundNumpy2(r.stillOwed) }));
}

/** Unsettled roommate balance across all months (or only months before `before`, yyyy-mm). */
export async function stillOwed(s: Storage, before?: string): Promise<number> {
  let rows = (await sharedRows(s)).filter((r) => r.shared_settled === 0);
  if (before) rows = rows.filter((r) => r.month < before);
  return roundPy2(sumPairwise(rows.map((r) => r.roommate)));
}

export interface RoommateMonth {
  month: string;
  sharedTotal: number;
  roommateOwes: number;
  settled: number;
  stillOwed: number;
  /** Carries unsettled amounts forward across months. */
  runningStillOwed: number;
}

export async function roommateByMonth(s: Storage, year: number, today = todayIso()): Promise<RoommateMonth[]> {
  const months = monthsOfYear(year, today);
  let carried = await stillOwed(s, months[0]);
  const out: RoommateMonth[] = [];
  for (const month of months) {
    const t = (await roommateByCategory(s, month)).at(-1)!;
    carried += t.stillOwed;
    out.push({ month, sharedTotal: t.sharedTotal, roommateOwes: t.roommateOwes, settled: t.settled, stillOwed: t.stillOwed, runningStillOwed: roundPy2(carried) });
  }
  return out;
}

/** Long table: month and category with the four amounts, for every month of `year` with shared rows. */
export async function roommateYearBreakdown(s: Storage, year: number, today = todayIso()): Promise<Array<RoommateRow & { month: string }>> {
  const out: Array<RoommateRow & { month: string }> = [];
  for (const month of monthsOfYear(year, today)) {
    for (const r of (await roommateByCategory(s, month)).filter((r) => r.category !== TOTAL)) out.push({ month, ...r });
  }
  return out;
}

export interface ItemizedRow {
  id: number;
  date: string;
  bank: string | null;
  description: string;
  category: string;
  amount: number;
  roommate: number;
  settled: boolean;
  settled_on: string | null;
}

/** The rows behind the roommate table, ordered by category then date. */
export async function itemized(s: Storage, month: string): Promise<ItemizedRow[]> {
  return (await sharedRows(s, [month]))
    .map((r) => ({ id: r.id, date: r.date, bank: r.bank, description: r.description, category: r.category!, amount: r.amount, roommate: r.roommate, settled: r.shared_settled === 1, settled_on: r.shared_settled_date }))
    .sort((a, b) => byName(a.category, b.category) || byName(a.date, b.date));
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** `1234.5` -> "1,234.50", like Python's f"{x:,.2f}". */
function money(n: number): string {
  const [int, dec] = Math.abs(n).toFixed(2).split(".");
  return `${n < 0 ? "-" : ""}${int!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${dec}`;
}

/** Plain-text Venmo/text request for what's still owed in `month`. */
export async function requestMessage(s: Storage, month: string): Promise<string> {
  const body = (await roommateByCategory(s, month)).filter((r) => r.category !== TOTAL && Math.abs(r.stillOwed) >= 0.005);
  const label = `${MONTH_NAMES[+month.slice(5, 7) - 1]} ${month.slice(0, 4)}`;
  if (!body.length) return `Shared expenses for ${label}: nothing outstanding.`;
  const pct = Math.round((1 - SHARED_SPLIT) * 100);
  const total = body.reduce((a, r) => a + r.stillOwed, 0);
  const lines = [`Shared expenses for ${label} (your ${pct}% share):`, ...body.map((r) => `- ${r.category}: $${money(r.stillOwed)}`), `Total: $${money(total)}`];
  const earlier = await stillOwed(s, month);
  if (earlier >= 0.005) lines.push(`(Plus $${money(earlier)} still open from earlier months, $${money(earlier + total)} in all.)`);
  return lines.join("\n");
}

/** Cleaned merchant names previously marked shared (a non-binding hint only). */
export async function sharedMerchantHints(s: Storage): Promise<Set<string>> {
  return new Set((await sharedRows(s)).map((r) => cleanDescription(r.description)));
}

// ---------- Sankey ----------
export interface SankeyData {
  labels: string[];
  source: number[];
  target: number[];
  value: number[];
  gross: number;
}

/** Gross -> taxes / other deductions / 401k / take-home; take-home -> categories (+ leftover or shortfall). */
export async function sankey(s: Storage, year: number, today = todayIso()): Promise<SankeyData | null> {
  const months = monthsOfYear(year, today);
  const pay = await paycheckSummary(s, months);
  const tx = await expensesFor(s, months);
  const spend = [...sumBy(tx, (t) => t.category!, (t) => t.effective)].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (pay.gross <= 0 && !spend.length) return null;

  const labels: string[] = [];
  const source: number[] = [];
  const target: number[] = [];
  const value: number[] = [];
  const node = (name: string) => {
    if (!labels.includes(name)) labels.push(name);
    return labels.indexOf(name);
  };
  const link = (a: string, b: string, v: number) => {
    if (v > 0.005) {
      source.push(node(a));
      target.push(node(b));
      value.push(roundPy2(v));
    }
  };
  const gross = "Gross income";
  const take = "Take-home";
  link(gross, "Taxes", pay.taxes);
  link(gross, "Other deductions", pay.other);
  link(gross, "401k", pay.retirement);
  link("Employer 401k match", "401k", pay.employer_match);
  link(gross, take, pay.take_home);
  const shortfall = sumPairwise(spend.map(([, v]) => v)) - pay.take_home;
  if (shortfall > 0.005) link("Shortfall (spent more than take-home)", take, shortfall);
  for (const [cat, v] of spend) link(take, cat, v);
  if (shortfall < -0.005) link(take, "Leftover", -shortfall);
  return { labels, source, target, value, gross: pay.gross };
}
