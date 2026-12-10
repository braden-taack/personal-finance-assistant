/**
 * The analyst toolkit: deterministic calculations the assistant calls instead of inventing numbers. Each returns its
 * inputs and assumptions with the results, and lists what it still needs from the owner (`missing_inputs`) rather than
 * guessing. Informational only, not financial, tax or investment advice.
 */
import { daysBetween } from "../dates";
import { effectiveBudget, effectivePaychecks, fetchExpenses, savingsCategories, type ExpenseRow } from "../repo";
import * as reports from "../reports";
import type { Storage } from "../storage/types";
import { cleanDescription, roundPy2, sumPairwise } from "../text";
import { addMonths, futureValue, median, monthlyToReach, monthsBetween, simulatePayoff } from "./calc";
import { LIMITS_2026, limit401k, limitHsa, limitIra, limitsFor, rothLimit, type Limits } from "./limits";
import { PLAN_STEP_LABELS, loadProfile, type PlanStep, type Profile } from "./profile";

export interface AnalystEnv {
  s: Storage;
  today: () => string;
  limits?: readonly Limits[];
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = Record<string, any>;
export const DISCLAIMER = "Informational only, based on the inputs and assumptions shown. Not financial, tax or investment advice.";
const r2 = roundPy2;
const sum = (a: readonly number[]) => sumPairwise([...a]);

export interface Missing {
  field: string;
  why: string;
}
export function envelope(tool: string, env: AnalystEnv, inputs: Out, assumptions: string[], missing: Missing[], body: Out): Out {
  // headline results first: small models skim long JSON, so totals must come before the long assumptions list
  return { tool, as_of: env.today(), ...(missing.length ? { missing_inputs: missing } : {}), ...body, inputs, assumptions, ...(missing.length ? {} : { missing_inputs: missing }), note: DISCLAIMER };
}

// ---------------------------------------------------------------- shared data
const prevMonths = (today: string, n: number) => Array.from({ length: n }, (_, i) => addMonths(`${today.slice(0, 7)}-01`, -(n - i)));

/** Monthly spending averaged over the last `n` complete months that fall on or after the first month with data. */
async function monthlyAverages(env: AnalystEnv, p: Profile, n: number) {
  const first = (await env.s.get<{ m: string | null }>("SELECT MIN(substr(date,1,7)) AS m FROM transactions WHERE kind='expense'"))?.m;
  let months = prevMonths(env.today(), n).filter((m) => first && m >= first);
  if (!months.length && first) months = [env.today().slice(0, 7)]; // new data set: use the current partial month rather than nothing
  const tx = await reports.expensesFor(env.s, months);
  const savings = new Set(await savingsCategories(env.s));
  const essentials = new Set(p.essentialCategories);
  const total = sum(tx.filter((t) => !savings.has(t.category!)).map((t) => t.effective));
  const ess = sum(tx.filter((t) => essentials.has(t.category!)).map((t) => t.effective));
  const k = Math.max(1, months.length);
  return { months, monthlyTotal: total / k, monthlyEssentials: ess / k, hasEssentialFlags: essentials.size > 0 };
}

const balanceOf = (p: Profile, kinds: readonly string[]) => sum(p.accounts.filter((a) => kinds.includes(a.kind)).map((a) => a.balance));
const MONTHS_BY_HOUSEHOLD = { single: 3, partner: 6, irregular: 9 } as const;

async function takeHomeAndSalary(env: AnalystEnv, month: string) {
  const lines = await effectivePaychecks(env.s, month);
  const monthly = (pred: (l: (typeof lines)[number]) => boolean) => sum(lines.filter((l) => l.period !== "commission" && pred(l)).map((l) => l.amount));
  const pay = await reports.paycheckSummary(env.s, [month]);
  return {
    pay,
    salaryMonthly: monthly((l) => l.category === "Income" && l.subcategory === "Salary"),
    contrib401kMonthly: monthly((l) => l.category !== "Income" && l.category !== "Employer" && l.subcategory === "401K"),
    employerMatchMonthly: monthly((l) => l.category === "Employer" && l.subcategory === "401K Match"),
    hsaMonthly: monthly((l) => l.category !== "Income" && l.category !== "Employer" && l.subcategory === "HSA"),
  };
}

// ---------------------------------------------------------------- cash flow
export async function savingsRate(env: AnalystEnv, a: { months?: number } = {}): Promise<Out> {
  const n = Math.max(1, Math.min(24, Math.trunc(a.months ?? 3)));
  let months = prevMonths(env.today(), n);
  const first = (await env.s.get<{ m: string | null }>("SELECT MIN(substr(date,1,7)) AS m FROM transactions WHERE kind='expense'"))?.m;
  months = months.filter((m) => first && m >= first);
  if (!months.length) months = [env.today().slice(0, 7)];
  const savings = new Set(await savingsCategories(env.s));
  const rows: Array<{ month: string; take_home: number; gross: number; liquid_saved: number; retirement_employee: number; retirement_employer: number }> = [];
  for (const m of months) {
    const summary = await reports.summaryByCategory(env.s, [m]);
    const pay = await reports.paycheckSummary(env.s, [m]);
    const liquid = sum(summary.filter((r) => savings.has(r.category)).map((r) => r.actual));
    rows.push({ month: m, take_home: pay.take_home, gross: pay.gross, liquid_saved: r2(liquid), retirement_employee: pay.retirement, retirement_employer: pay.employer_match });
  }
  const t = (k: "take_home" | "gross" | "liquid_saved" | "retirement_employee" | "retirement_employer") => sum(rows.map((r) => r[k]));
  const pct = (x: number, d: number) => (d > 0 ? r2((x / d) * 100) : null);
  return envelope("savings_rate", env, { months }, [
    "Liquid saved = actual spending in categories flagged as savings (my share).",
    "Retirement = employee 401K deductions plus the employer match from the paychecks table.",
  ], [], {
    months: rows,
    rate_of_take_home_pct: pct(t("liquid_saved"), t("take_home")),
    rate_of_gross_pct_employee_only: pct(t("liquid_saved") + t("retirement_employee"), t("gross")),
    rate_of_gross_pct_with_employer_match: pct(t("liquid_saved") + t("retirement_employee") + t("retirement_employer"), t("gross")),
  });
}

export async function cashFlowForecast(env: AnalystEnv, a: { startingBalance?: number } = {}): Promise<Out> {
  const p = await loadProfile(env.s);
  const today = env.today();
  const month = today.slice(0, 7);
  const daysInMonth = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();
  const day = +today.slice(8, 10);
  const lines = await effectivePaychecks(env.s, month);
  const takeHome = (period: string) => reports.paycheckSummary(env.s, [month]).then(() => sum(lines.filter((l) => l.period === period).map((l) => (l.category === "Income" ? l.amount : l.category === "Employer" ? 0 : -l.amount))));
  // the regular paychecks are assumed to land on the 15th and the last day of the month; a commission check is not forecast
  const remainingIncome = (day < 15 ? await takeHome("mid") : 0) + (day < daysInMonth ? await takeHome("end") : 0);
  const summary = await reports.summaryByCategory(env.s, [month]);
  const savings = new Set(await savingsCategories(env.s));
  const body = summary.filter((r) => r.category !== reports.TOTAL);
  const budgetRemaining = sum(body.map((r) => Math.max(0, r.budget - r.actual)));
  const spentSoFar = sum(body.filter((r) => !savings.has(r.category)).map((r) => r.actual));
  const savingsBudgetLeft = sum(body.filter((r) => savings.has(r.category)).map((r) => Math.max(0, r.budget - r.actual)));
  const runRate = day > 0 ? (spentSoFar / day) * (daysInMonth - day) + savingsBudgetLeft : 0;
  const cash = a.startingBalance ?? balanceOf(p, ["cash"]);
  const missing: Missing[] = a.startingBalance === undefined && !p.accounts.some((x) => x.kind === "cash") ? [{ field: "accounts (kind cash)", why: "Needed to project a balance; without it only the net change is shown." }] : [];
  const haveCash = missing.length === 0;
  return envelope("cash_flow_forecast", env, { month, today, starting_cash: haveCash ? r2(cash) : null }, [
    "Regular paychecks are assumed to arrive on the 15th and the last day of the month; a commission check is not forecast.",
    "Budget-based case: every category spends what is left of its budget. Run-rate case: non-savings spending continues at this month's daily average, plus the unspent savings budget.",
    "Savings categories count as cash leaving the account.",
  ], missing, {
    remaining_take_home: r2(remainingIncome), spent_so_far_excluding_savings: r2(spentSoFar), days_left: daysInMonth - day,
    budget_based: { remaining_spending: r2(budgetRemaining), net_change: r2(remainingIncome - budgetRemaining), projected_month_end_balance: haveCash ? r2(cash + remainingIncome - budgetRemaining) : null },
    run_rate_based: { remaining_spending: r2(runRate), net_change: r2(remainingIncome - runRate), projected_month_end_balance: haveCash ? r2(cash + remainingIncome - runRate) : null },
  });
}

// ---------------------------------------------------------------- recurring charges
type Cadence = "weekly" | "biweekly" | "monthly" | "quarterly" | "annual";
const CADENCES: Array<{ name: Cadence; lo: number; hi: number; perYear: number }> = [
  { name: "weekly", lo: 6, hi: 8, perYear: 52 }, { name: "biweekly", lo: 12, hi: 16, perYear: 26 }, { name: "monthly", lo: 26, hi: 35, perYear: 12 },
  { name: "quarterly", lo: 80, hi: 100, perYear: 4 }, { name: "annual", lo: 350, hi: 380, perYear: 1 },
];

export async function recurringDetector(env: AnalystEnv, a: { months?: number; minOccurrences?: number } = {}): Promise<Out> {
  const span = Math.max(3, Math.min(36, Math.trunc(a.months ?? 12)));
  const minOcc = Math.max(3, Math.trunc(a.minOccurrences ?? 3));
  const since = `${addMonths(`${env.today().slice(0, 7)}-01`, -span)}-01`;
  const tx = (await fetchExpenses(env.s, { start: since })).filter((t) => t.amount > 0);
  const groups = new Map<string, ExpenseRow[]>();
  for (const t of tx) {
    const k = cleanDescription(t.description);
    if (k) groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  const items: Out[] = [];
  for (const [key, rows] of groups) {
    if (rows.length < minOcc) continue;
    const sorted = [...rows].sort((x, y) => (x.date < y.date ? -1 : 1));
    const gaps = sorted.slice(1).map((t, i) => daysBetween(t.date, sorted[i]!.date));
    const med = median(gaps);
    const cad = CADENCES.find((c) => med >= c.lo && med <= c.hi);
    if (!cad) continue;
    const regular = gaps.filter((g) => g >= cad.lo * 0.75 && g <= cad.hi * 1.25).length / gaps.length;
    if (regular < 0.7) continue;
    const amounts = sorted.map((t) => t.amount);
    const typical = median(amounts);
    const spread = typical ? (Math.max(...amounts) - Math.min(...amounts)) / typical : 0;
    const last = sorted.at(-1)!;
    const earlier = median(amounts.slice(0, -1));
    items.push({
      merchant: key, example: last.description, cadence: cad.name, occurrences: sorted.length, typical_amount: r2(typical), amount_pattern: spread <= 0.25 ? "fixed" : "variable",
      first_date: sorted[0]!.date, last_date: last.date, last_amount: r2(last.amount), next_expected: new Date(Date.parse(`${last.date}T00:00:00Z`) + med * 86_400_000).toISOString().slice(0, 10),
      annualized_cost: r2(typical * cad.perYear), category: last.category, change_vs_earlier_pct: earlier ? r2(((last.amount - earlier) / earlier) * 100) : null,
    });
  }
  items.sort((x, y) => y.annualized_cost - x.annualized_cost);
  return envelope("recurring_detector", env, { months: span, min_occurrences: minOcc }, [
    "A charge is recurring when the same cleaned merchant name repeats at least the minimum times at a steady interval (weekly, biweekly, monthly, quarterly or annual) in at least 70% of the gaps.",
    "Annualized cost uses the typical (median) amount times payments per year. Amounts are full amounts, not my share.",
  ], [], { count: items.length, total_annualized: r2(sum(items.map((i) => i.annualized_cost))), items: items.slice(0, 50) });
}

export async function subscriptionAudit(env: AnalystEnv, a: { months?: number } = {}): Promise<Out> {
  const rec = await recurringDetector(env, { months: a.months });
  const today = env.today();
  const p = await loadProfile(env.s);
  const savings = new Set(await savingsCategories(env.s));
  const essentials = new Set(p.essentialCategories);
  const monthlyOf = (i: Out): number => (i.cadence === "monthly" ? i.typical_amount : i.cadence === "quarterly" ? i.typical_amount / 3 : i.typical_amount / 12);
  const fixed = (rec.items as Out[]).filter((i) => i.amount_pattern === "fixed" && ["monthly", "annual", "quarterly"].includes(i.cadence));
  const reasonFor = (i: Out): string | null => (savings.has(i.category) ? "savings category" : essentials.has(i.category) ? "essential category" : monthlyOf(i) > 300 ? "over $300 a month" : null);
  const excluded = fixed.map((i) => ({ merchant: i.merchant, category: i.category, typical_amount: i.typical_amount, cadence: i.cadence, reason: reasonFor(i) })).filter((i) => i.reason);
  const subs = fixed.filter((i) => !reasonFor(i));
  const flagged: Out[] = subs.map((i) => ({
    ...i,
    price_increase: i.change_vs_earlier_pct !== null && i.change_vs_earlier_pct > 3 && i.last_amount - i.typical_amount > 0.5,
    may_have_ended: daysBetween(today, i.next_expected) > 45,
  }));
  const monthlyEq = monthlyOf;
  const byCat = new Map<string, number>();
  for (const i of flagged) byCat.set(i.category ?? "Uncategorized", (byCat.get(i.category ?? "Uncategorized") ?? 0) + monthlyEq(i));
  return envelope("subscription_audit", env, { months: rec.inputs.months }, [
    ...(rec.assumptions as string[]),
    "A subscription here is a recurring charge with a fixed amount and a monthly, quarterly or annual cadence, that is not in a savings category, not in a category you flagged essential (rent, utilities...), and not over $300 a month. Those are listed under excluded so nothing is hidden.",
    "price_increase: the latest charge is more than 3% (and 50 cents) above the earlier typical amount. may_have_ended: the next expected charge is over 45 days overdue.",
  ], [], {
    count: flagged.length, monthly_cost: r2(sum(flagged.map(monthlyEq))), annual_cost: r2(sum(flagged.map(monthlyEq)) * 12),
    price_increases: flagged.filter((i) => i.price_increase).length, excluded, may_have_ended: flagged.filter((i) => i.may_have_ended).length,
    by_category: [...byCat].map(([category, monthly]) => ({ category, monthly_cost: r2(monthly) })).sort((x, y) => y.monthly_cost - x.monthly_cost), items: flagged,
  });
}

export async function anomalyFinder(env: AnalystEnv, a: { months?: number } = {}): Promise<Out> {
  const span = Math.max(1, Math.min(24, Math.trunc(a.months ?? 6)));
  const since = `${addMonths(`${env.today().slice(0, 7)}-01`, -span + 1)}-01`;
  const all = (await fetchExpenses(env.s)).filter((t) => t.amount > 0);
  const recent = all.filter((t) => t.date >= since);
  const unusual: Out[] = [];
  const byCat = new Map<string, number[]>();
  for (const t of all) byCat.set(t.category ?? "Uncategorized", [...(byCat.get(t.category ?? "Uncategorized") ?? []), t.amount]);
  for (const t of recent) {
    const amounts = byCat.get(t.category ?? "Uncategorized")!;
    if (amounts.length < 8) continue;
    const med = median(amounts);
    const mad = 1.4826 * median(amounts.map((x) => Math.abs(x - med)));
    if (mad > 0 && t.amount > med + 3.5 * mad && t.amount >= 2 * med && t.amount >= 50) unusual.push({ id: t.id, date: t.date, description: t.description, category: t.category, amount: r2(t.amount), category_median: r2(med), times_median: r2(t.amount / med) });
  }
  const dupes: Out[] = [];
  for (let i = 0; i < recent.length; i++) for (let j = i + 1; j < recent.length; j++) {
    const x = recent[i]!, y = recent[j]!;
    if (x.amount === y.amount && x.bank === y.bank && Math.abs(daysBetween(x.date, y.date)) <= 3 && cleanDescription(x.description) === cleanDescription(y.description)) dupes.push({ ids: [x.id, y.id], dates: [x.date, y.date], description: x.description, amount: r2(x.amount), bank: x.bank });
  }
  const seen = new Map<string, number>();
  for (const t of all) seen.set(cleanDescription(t.description), (seen.get(cleanDescription(t.description)) ?? 0) + 1);
  const firstTimeLarge = recent.filter((t) => seen.get(cleanDescription(t.description)) === 1 && t.amount >= 100 && byCat.get(t.category ?? "Uncategorized")!.length >= 8 && t.amount > 3 * median(byCat.get(t.category ?? "Uncategorized")!))
    .map((t) => ({ id: t.id, date: t.date, description: t.description, category: t.category, amount: r2(t.amount) }));
  return envelope("anomaly_finder", env, { months: span }, [
    "Unusual amount: more than 3.5 robust deviations (median absolute deviation) above the category's median, at least 2x the median and at least $50, in categories with 8+ transactions.",
    "Possible duplicate: same bank, same cleaned merchant and identical amount within 3 days.",
    "First-time large: a merchant seen only once, at least $100 and over 3x its category's median.",
  ], [], { unusual_amounts: unusual.slice(0, 25), possible_duplicates: dupes.slice(0, 25), first_time_large: firstTimeLarge.slice(0, 25) });
}

// ---------------------------------------------------------------- safety net
export async function emergencyFundTarget(env: AnalystEnv, a: { monthlyContribution?: number } = {}): Promise<Out> {
  const p = await loadProfile(env.s);
  const avg = await monthlyAverages(env, p, 3);
  const missing: Missing[] = [];
  if (!avg.hasEssentialFlags) missing.push({ field: "essentialCategories", why: "Mark which categories are essentials (rent, utilities, groceries...) so the target reflects only necessities. Until then all non-savings spending is used, which overstates it." });
  if (!p.household) missing.push({ field: "household", why: "single (3 months), partner or dependents (6), sole or irregular earner (9)." });
  if (p.starterBasis === "deductible" && p.deductible === null) missing.push({ field: "deductible", why: "Your highest insurance deductible, if you use it as the starter fund." });
  const base = avg.hasEssentialFlags ? avg.monthlyEssentials : avg.monthlyTotal;
  const months = p.household ? MONTHS_BY_HOUSEHOLD[p.household] : null;
  const current = balanceOf(p, ["emergency", "savings"]);
  const starter = p.starterBasis === "deductible" ? p.deductible : base;
  const full = months !== null ? base * months : null;
  const gap = (t: number | null) => (t === null ? null : Math.max(0, t - current));
  const eta = (g: number | null) => (g === null ? null : g === 0 ? 0 : a.monthlyContribution && a.monthlyContribution > 0 ? Math.ceil(g / a.monthlyContribution) : null);
  return envelope("emergency_fund_target", env, { months_averaged: avg.months, essentials_flagged: avg.hasEssentialFlags, household: p.household, starter_basis: p.starterBasis, current_emergency_savings: r2(current) }, [
    "Monthly essentials = average over the last 3 complete months of spending in categories you flagged essential (my share).",
    "Current savings = accounts of kind emergency or savings in your inputs; interest is ignored in the months-to-fund estimate.",
    "Sources differ on the starter fund: one month of essentials, or your highest insurance deductible. This is a setting.",
  ], missing, {
    monthly_essentials: r2(base),
    starter_fund: { target: starter === null ? null : r2(starter), gap: starter === null ? null : r2(gap(starter)!), months_to_fund: eta(starter === null ? null : gap(starter)) },
    full_fund: { months_of_essentials: months, target: full === null ? null : r2(full), gap: full === null ? null : r2(gap(full)!), months_to_fund: eta(gap(full)) },
  });
}

export async function runway(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const avg = await monthlyAverages(env, p, 3);
  const liquid = balanceOf(p, ["cash", "emergency", "savings"]);
  const missing: Missing[] = p.accounts.some((x) => ["cash", "emergency", "savings"].includes(x.kind)) ? [] : [{ field: "accounts", why: "Add your cash, emergency and savings balances." }];
  if (!avg.hasEssentialFlags) missing.push({ field: "essentialCategories", why: "Flag essential categories for the essentials-only runway." });
  const months = (m: number) => (m > 0 ? r2(liquid / m) : null);
  return envelope("runway", env, { months_averaged: avg.months, liquid_balance: r2(liquid) }, [
    "Liquid balance = accounts of kind cash, emergency and savings. Spending is the 3-month average (my share), excluding savings categories.",
  ], missing, { monthly_essentials: avg.hasEssentialFlags ? r2(avg.monthlyEssentials) : null, monthly_spending: r2(avg.monthlyTotal), months_covered_essentials: avg.hasEssentialFlags ? months(avg.monthlyEssentials) : null, months_covered_all_spending: months(avg.monthlyTotal) });
}

// ---------------------------------------------------------------- debt
export async function debtPayoffPlanner(env: AnalystEnv, a: { extraPerMonth?: number } = {}): Promise<Out> {
  const p = await loadProfile(env.s);
  const debts = p.debts.filter((d) => d.balance > 0);
  const extra = Math.max(0, a.extraPerMonth ?? 0);
  if (!debts.length) return envelope("debt_payoff_planner", env, { extra_per_month: extra }, [], [{ field: "debts", why: "Add each debt with its balance, APR and minimum payment." }], { strategies: [] });
  const input = debts.map((d) => ({ name: d.name, balance: d.balance, apr: d.aprPct / 100, minPayment: d.minPayment }));
  const budget = sum(input.map((d) => d.minPayment)) + extra;
  const date = (m: number) => addMonths(`${env.today().slice(0, 7)}-01`, m);
  const strat = (s: "avalanche" | "snowball") => {
    const r = simulatePayoff(input, budget, s);
    return { strategy: s, feasible: r.feasible, months: r.feasible ? r.months : null, payoff_month: r.feasible ? date(r.months) : null, total_interest: r2(r.totalInterest), total_paid: r2(r.totalPaid), payoff_order: r.order.map((o) => ({ name: o.name, month: date(o.paidOffInMonth) })) };
  };
  const av = strat("avalanche"), sn = strat("snowball");
  return envelope("debt_payoff_planner", env, { debts: input.map((d) => ({ ...d, apr_pct: r2(d.apr * 100) })), monthly_budget: r2(budget), extra_per_month: extra }, [
    "The monthly budget is the sum of minimum payments plus the extra amount, held constant; payments freed by a paid-off debt roll to the next.",
    "Interest accrues monthly at APR/12 on the balance before each payment. Avalanche targets the highest APR first, snowball the smallest balance.",
    "No new charges are assumed.",
  ], [], { strategies: [av, sn], interest_saved_by_avalanche: r2(sn.total_interest - av.total_interest), months_difference: av.months !== null && sn.months !== null ? sn.months - av.months : null });
}

export async function utilization(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const cards = p.debts.filter((d) => d.kind === "card" && (d.limit ?? 0) > 0);
  const missing: Missing[] = cards.length ? [] : [{ field: "debts (card limit)", why: "Add each credit card with its balance and credit limit." }];
  const rows = cards.map((c) => ({ name: c.name, balance: r2(c.balance), limit: c.limit!, utilization_pct: r2((c.balance / c.limit!) * 100), pay_down_to_30pct: r2(Math.max(0, c.balance - 0.3 * c.limit!)), pay_down_to_10pct: r2(Math.max(0, c.balance - 0.1 * c.limit!)) }));
  const bal = sum(cards.map((c) => c.balance)), lim = sum(cards.map((c) => c.limit!));
  return envelope("utilization", env, { cards: rows.length }, ["Utilization = balance / credit limit, using the balances you entered (not statement balances).", "Under 30% is the common rule of thumb; under 10% is often cited as better. Scoring models vary."], missing, { overall_utilization_pct: lim ? r2((bal / lim) * 100) : null, cards: rows });
}

// ---------------------------------------------------------------- retirement
export async function matchGap(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const month = env.today().slice(0, 7);
  const t = await takeHomeAndSalary(env, month);
  const missing: Missing[] = [];
  if (p.matchRatePct === null || p.matchCapPct === null) missing.push({ field: "matchRatePct, matchCapPct", why: "How your employer matches: they add X% of what you contribute, on contributions up to Y% of salary (for example 50% of the first 6%)." });
  if (t.salaryMonthly <= 0) missing.push({ field: "paychecks (Income / Salary)", why: "A salary line in your paychecks is needed to turn percentages into dollars." });
  const currentPct = t.salaryMonthly > 0 ? (t.contrib401kMonthly / t.salaryMonthly) * 100 : null;
  const body: Out = { salary_monthly: r2(t.salaryMonthly), current_contribution_pct: currentPct === null ? null : r2(currentPct), current_contribution_monthly: r2(t.contrib401kMonthly), employer_match_in_paychecks_monthly: r2(t.employerMatchMonthly) };
  if (!missing.length && currentPct !== null) {
    const rate = p.matchRatePct! / 100, cap = p.matchCapPct!;
    const now = (Math.min(currentPct, cap) / 100) * rate * t.salaryMonthly, full = (cap / 100) * rate * t.salaryMonthly;
    Object.assign(body, {
      contribution_pct_for_full_match: cap, extra_contribution_pct_needed: r2(Math.max(0, cap - currentPct)), extra_contribution_monthly: r2(Math.max(0, ((cap - currentPct) / 100) * t.salaryMonthly)),
      employer_match_now_monthly: r2(now), employer_match_full_monthly: r2(full), match_left_on_table_monthly: r2(full - now), match_left_on_table_yearly: r2((full - now) * 12),
      full_match_captured: currentPct >= cap,
    });
  }
  return envelope("match_gap", env, { match_rate_pct: p.matchRatePct, match_cap_pct: p.matchCapPct, month }, [
    "Percentages are of the Income/Salary line in this month's (or the latest earlier month's) regular paychecks; commission is excluded.",
    "Contribution = the 401K deduction line in those paychecks. The match formula is the one you entered, not read from a plan document.",
  ], missing, body);
}

export async function contributionRoom(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const today = env.today();
  const year = +today.slice(0, 4);
  const { limits, stale } = limitsFor(year, env.limits ?? [LIMITS_2026]);
  const monthsLeft = Math.max(1, 12 - +today.slice(5, 7) + 1);
  const months = Array.from({ length: +today.slice(5, 7) }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  let k401 = 0, hsa = 0;
  for (const m of months) { const t = await takeHomeAndSalary(env, m); k401 += t.contrib401kMonthly; hsa += t.hsaMonthly; }
  const missing: Missing[] = [];
  if (p.age === null) missing.push({ field: "age", why: "Catch-up limits start at 50 (401k, IRA), 55 (HSA) and 60-63 (higher 401k catch-up)." });
  const ytd401 = p.ytd.contrib401k ?? k401;
  const ytdHsa = p.ytd.hsa ?? hsa;
  const ytdIra = p.ytd.ira ?? 0;
  const lim401 = limit401k(limits, p.age), limIra = limitIra(limits, p.age);
  const row = (name: string, limit: number, ytd: number) => ({ account: name, annual_limit: limit, contributed_ytd: r2(ytd), room_left: r2(Math.max(0, limit - ytd)), per_month_to_max: r2(Math.max(0, limit - ytd) / monthsLeft) });
  const out: Out[] = [row("401(k)/403(b)/457/TSP employee deferral", lim401, ytd401)];
  let roth: Out | null = null;
  if (p.filing && p.magi !== null) {
    const rl = rothLimit(limits, limIra, p.filing, p.magi);
    roth = { ...row("Roth IRA (after income phase-out)", rl, ytdIra), traditional_ira_limit_before_phase_out: limIra, magi: p.magi };
    out.push(roth);
  } else {
    missing.push({ field: "filing, magi", why: "Filing status and modified AGI decide how much of the Roth IRA limit you can use." });
    out.push(row("IRA (Roth eligibility not checked)", limIra, ytdIra));
  }
  if (p.hsaCoverage && p.hsaCoverage !== "none") out.push(row(`HSA (${p.hsaCoverage})`, limitHsa(limits, p.hsaCoverage, p.age), ytdHsa));
  else if (p.hsaCoverage === null) missing.push({ field: "hsaCoverage", why: "self, family or none (HSA needs a high-deductible health plan)." });
  return envelope("contribution_room", env, { year, age: p.age, months_left_including_this_one: monthsLeft }, [
    `Limits are for ${limits.year}, as of ${limits.asOf}${stale ? ` (NOT current: it is ${year}, update the limits file)` : ""}. Sources: ${Object.values(limits.sources).join(", ")}.`,
    "Year-to-date 401(k) and HSA come from the paycheck lines for the months of this year that have paychecks saved (earlier months are not back-filled); override them in your inputs if that understates what you paid.",
    "IRA contributions aren't in the paychecks table; enter the year-to-date figure in your inputs.",
  ], missing, { limits_stale: stale, accounts: out });
}

export async function retirementProjection(env: AnalystEnv, a: { returnsPct?: number[]; inflationPct?: number } = {}): Promise<Out> {
  const p = await loadProfile(env.s);
  const t = await takeHomeAndSalary(env, env.today().slice(0, 7));
  const missing: Missing[] = [];
  if (p.age === null || p.retirementAge === null) missing.push({ field: "age, retirementAge", why: "Years to retirement." });
  const bal = balanceOf(p, ["retirement"]);
  if (!p.accounts.some((x) => x.kind === "retirement")) missing.push({ field: "accounts (kind retirement)", why: "Your current retirement balance (401k, IRA...)." });
  const years = p.age !== null && p.retirementAge !== null ? Math.max(0, p.retirementAge - p.age) : null;
  const monthly = t.contrib401kMonthly + t.employerMatchMonthly;
  const returns = (a.returnsPct?.length ? a.returnsPct : [p.expectedReturnPct - 2, p.expectedReturnPct, p.expectedReturnPct + 2]).slice(0, 5);
  const infl = a.inflationPct ?? null;
  const scenarios = years === null ? [] : returns.map((rp) => {
    const nominal = futureValue(bal, monthly, rp / 100, years * 12);
    return { annual_return_pct: rp, balance_at_retirement: r2(nominal), ...(infl !== null ? { in_todays_dollars: r2(nominal / (1 + infl / 100) ** years) } : {}) };
  });
  return envelope("retirement_projection", env, { current_retirement_balance: r2(bal), monthly_contribution_employee_plus_match: r2(monthly), years_to_retirement: years, inflation_pct: infl }, [
    "Contributions stay at the current monthly amount (employee 401K plus the employer match line in your paychecks) with no raises, and are made at month end.",
    "Returns are constant nominal annual rates compounded monthly. These are scenarios, not forecasts; markets don't return a steady rate.",
    "Only accounts of kind retirement count toward the starting balance.",
  ], missing, { scenarios, total_contributions: years === null ? null : r2(monthly * years * 12) });
}

// ---------------------------------------------------------------- net worth and investing
export async function netWorth(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const byKind = new Map<string, number>();
  for (const x of p.accounts) byKind.set(x.kind, (byKind.get(x.kind) ?? 0) + x.balance);
  const assets = sum([...byKind.values()]), liabilities = sum(p.debts.map((d) => d.balance));
  return envelope("net_worth", env, { accounts: p.accounts.length, debts: p.debts.length }, [
    "Assets are the account balances you entered; liabilities are the debt balances you entered. Property, vehicles and other assets are not included unless you add them as accounts.",
    "Investment holdings are used for allocation and fees only, so they are not added on top of account balances.",
  ], p.accounts.length || p.debts.length ? [] : [{ field: "accounts, debts", why: "Enter your balances." }], { assets: r2(assets), liabilities: r2(liabilities), net_worth: r2(assets - liabilities), assets_by_kind: [...byKind].map(([kind, balance]) => ({ kind, balance: r2(balance) })).sort((x, y) => y.balance - x.balance) });
}

export async function allocationDrift(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const total = sum(p.holdings.map((h) => h.value));
  const classes = new Set([...p.holdings.map((h) => h.assetClass), ...Object.keys(p.targetAllocation)]);
  const rows = [...classes].map((c) => {
    const value = sum(p.holdings.filter((h) => h.assetClass === c).map((h) => h.value));
    const target = p.targetAllocation[c] ?? null;
    const actualPct = total ? (value / total) * 100 : 0;
    return { asset_class: c, value: r2(value), actual_pct: r2(actualPct), target_pct: target, drift_points: target === null ? null : r2(actualPct - target), rebalance_amount: target === null ? null : r2((target / 100) * total - value) };
  }).sort((x, y) => y.value - x.value);
  const missing: Missing[] = [];
  if (!p.holdings.length) missing.push({ field: "holdings", why: "Enter each fund with its asset class and value." });
  if (!Object.keys(p.targetAllocation).length) missing.push({ field: "targetAllocation", why: "Enter your target percentages by asset class (they must add to 100)." });
  return envelope("allocation_drift", env, { total_value: r2(total) }, ["rebalance_amount is what to add (+) or sell (-) in each class to reach the target without changing the total. Trading and tax effects are not considered.", "Drift above 5 percentage points is flagged, a common rule of thumb."], missing, { classes: rows, flagged: rows.filter((r) => r.drift_points !== null && Math.abs(r.drift_points) > 5).map((r) => r.asset_class) });
}

export async function feeDrag(env: AnalystEnv, a: { years?: number } = {}): Promise<Out> {
  const p = await loadProfile(env.s);
  const years = Math.max(1, Math.min(50, Math.trunc(a.years ?? 30)));
  const g = p.expectedReturnPct / 100, BASE = 0.0005;
  const funds = p.holdings.filter((h) => h.expenseRatioPct !== undefined);
  const rows = funds.map((h) => {
    const er = h.expenseRatioPct! / 100;
    const keep = h.value * (1 + g - er) ** years, cheap = h.value * (1 + g - BASE) ** years;
    return { name: h.name, value: r2(h.value), expense_ratio_pct: h.expenseRatioPct, annual_fee: r2(h.value * er), cost_over_period_vs_baseline: r2(Math.max(0, cheap - keep)) };
  });
  const value = sum(funds.map((h) => h.value));
  return envelope("fee_drag", env, { years, expected_return_pct: p.expectedReturnPct, baseline_expense_ratio_pct: BASE * 100, funds: funds.length }, [
    "Each holding grows at the expected return minus its expense ratio; the baseline is the same holding at 0.05%.",
    "Lump sum only: future contributions are not modelled. Other costs (advisory fees, trading, taxes) are not included.",
    "This compares costs. It does not recommend any fund.",
  ], funds.length ? [] : [{ field: "holdings (expense ratio)", why: "Enter each fund's value and expense ratio." }], { annual_fees_total: r2(sum(rows.map((r) => r.annual_fee))), weighted_expense_ratio_pct: value ? r2((sum(funds.map((h) => h.value * h.expenseRatioPct!)) / value)) : null, cost_over_period_vs_baseline_total: r2(sum(rows.map((r) => r.cost_over_period_vs_baseline))), funds: rows });
}

// ---------------------------------------------------------------- goals
export async function goalPlanner(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const today = env.today();
  const goals = p.goals.map((g) => {
    const months = monthsBetween(today, g.byDate);
    const rate = (g.apyPct ?? 0) / 100;
    const needed = monthlyToReach(g.target, g.saved, rate, months);
    return { name: g.name, target: g.target, saved: g.saved, by: g.byDate, months_left: months, past_due: months <= 0 && g.saved < g.target, monthly_needed: r2(needed), apy_pct: g.apyPct ?? 0, remaining: r2(Math.max(0, g.target - g.saved)) };
  });
  return envelope("goal_planner", env, { goals: goals.length }, ["Deposits are made at month end and earn the APY you entered (0 if none), compounded monthly.", "Months left counts calendar months between today and the target date."], goals.length ? [] : [{ field: "goals", why: "Add a goal with a target amount and date." }], { total_monthly_needed: r2(sum(goals.map((g) => g.monthly_needed))), goals });
}

export async function sinkingFunds(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const month = +env.today().slice(5, 7);
  const rows = p.sinkingFunds.map((f) => {
    const until = ((f.dueMonth - month + 12) % 12) || 12; // months until the next due month, counting this one as 0 only if due later
    return { name: f.name, amount: f.amount, due_month: f.dueMonth, months_until_due: until, monthly_set_aside: r2(f.amount / 12), balance_target_today: r2(f.amount * ((12 - until) / 12)) };
  });
  return envelope("sinking_funds", env, { funds: rows.length }, ["Each yearly expense is set aside evenly over 12 months (amount / 12). The balance target today assumes you have been saving evenly since the previous due date."], rows.length ? [] : [{ field: "sinkingFunds", why: "Add yearly or irregular expenses (insurance, gifts, car registration...) with a due month." }], { total_monthly_set_aside: r2(sum(rows.map((r) => r.monthly_set_aside))), total_balance_target_today: r2(sum(rows.map((r) => r.balance_target_today))), funds: rows });
}

// ---------------------------------------------------------------- paychecks
export async function paycheckAnalyzer(env: AnalystEnv, a: { month?: string } = {}): Promise<Out> {
  const month = a.month ?? env.today().slice(0, 7);
  const lines = (await effectivePaychecks(env.s, month)).filter((l) => l.period !== "commission");
  const periods = ["mid", "end"] as const;
  const gross = sum(lines.filter((l) => l.category === "Income").map((l) => l.amount));
  const cat = (c: string) => sum(lines.filter((l) => l.category === c).map((l) => l.amount));
  const sub = (s: string) => sum(lines.filter((l) => l.category !== "Income" && l.category !== "Employer" && l.subcategory === s).map((l) => l.amount));
  const taxes = cat("FED Taxes") + cat("State Taxes") + cat("Local");
  const ss = sub("Social Security"), med = sub("Medicare");
  const pct = (x: number) => (gross > 0 ? r2((x / gross) * 100) : null);
  const deductions = lines.filter((l) => l.category !== "Income" && l.category !== "Employer");
  const flags: string[] = [];
  if (gross > 0) {
    if (Math.abs(ss - 0.062 * gross) > 0.01 * gross * 0.062 + 0.5) flags.push(`Social Security is ${pct(ss)}% of gross; the usual rate is 6.2% (it stops once income passes the yearly wage base).`);
    if (Math.abs(med - 0.0145 * gross) > 0.01 * gross * 0.0145 + 0.5) flags.push(`Medicare is ${pct(med)}% of gross; the usual rate is 1.45% (0.9% more above $200,000).`);
  }
  return envelope("paycheck_analyzer", env, { month, paychecks: periods.length }, [
    "Uses the two regular paychecks of the month (commission excluded), with carry-forward from the latest earlier month if none are saved.",
    "Effective tax rate is withheld taxes (federal, state, local, including Social Security and Medicare) divided by gross.",
    "The FICA check compares the lines to the statutory rates only; it can't tell whether federal income tax withholding matches your actual liability.",
  ], gross > 0 ? [] : [{ field: "paychecks", why: "No paychecks with income found for this month or earlier." }], {
    gross_monthly: r2(gross), take_home_monthly: r2(gross - sum(deductions.map((l) => l.amount))), taxes_monthly: r2(taxes), effective_tax_rate_pct: pct(taxes),
    federal_pct: pct(cat("FED Taxes")), state_pct: pct(cat("State Taxes")), local_pct: pct(cat("Local")), social_security_pct: pct(ss), medicare_pct: pct(med),
    retirement_pretax_pct: pct(sub("401K")), take_home_pct: pct(gross - sum(deductions.map((l) => l.amount))), annualized_gross: r2(gross * 12),
    deduction_breakdown: deductions.map((l) => ({ category: l.category, subcategory: l.subcategory, monthly: r2(l.amount), pct_of_gross: pct(l.amount) })), flags,
  });
}

// ---------------------------------------------------------------- planning order and surplus waterfall
export async function planningWaterfall(env: AnalystEnv): Promise<Out> {
  const p = await loadProfile(env.s);
  const today = env.today();
  const month = today.slice(0, 7);
  const t = await takeHomeAndSalary(env, month);
  const budget = sum((await effectiveBudget(env.s, month)).map((b) => b.amount));
  const surplus = t.pay.take_home - budget;
  const avg = await monthlyAverages(env, p, 3);
  const essentials = avg.hasEssentialFlags ? avg.monthlyEssentials : avg.monthlyTotal;
  const cash = balanceOf(p, ["emergency", "savings"]);
  const missing: Missing[] = [];
  const need = (field: string, why: string) => missing.push({ field, why });
  const monthsLeft = Math.max(1, 12 - +today.slice(5, 7) + 1);
  const year = +today.slice(0, 4);
  const { limits } = limitsFor(year, env.limits ?? [LIMITS_2026]);
  let left = Math.max(0, surplus);
  const steps: Out[] = [];

  const calc: Record<PlanStep, () => { remaining: number | null; monthly: number | null; detail: string; rule: string }> = {
    essentials: () => ({ remaining: null, monthly: null, rule: "Pay for necessities and the minimum on every debt so nothing goes late.", detail: surplus >= 0 ? "Assumed covered: income exceeds the budget." : `The budget exceeds take-home by ${r2(-surplus)}, so cut spending before anything else.` }),
    starter_fund: () => {
      const target = p.starterBasis === "deductible" ? p.deductible : essentials;
      if (target === null) need("deductible", "Needed because the starter fund is set to your highest insurance deductible.");
      return { remaining: target === null ? null : Math.max(0, target - cash), monthly: null, rule: "Sources differ: one month of essential expenses, or your highest insurance deductible (a setting).", detail: target === null ? "Needs your deductible." : `Target ${r2(target)}, saved ${r2(cash)}.` };
    },
    match: () => {
      if (p.matchRatePct === null || p.matchCapPct === null) need("matchRatePct, matchCapPct", "Your employer's match formula.");
      if (t.salaryMonthly <= 0) need("paychecks (Income / Salary)", "A salary line to convert percentages to dollars.");
      const cur = t.salaryMonthly > 0 ? (t.contrib401kMonthly / t.salaryMonthly) * 100 : null;
      const costPct = cur === null || p.matchCapPct === null ? null : Math.max(0, p.matchCapPct - cur);
      return { remaining: costPct === null ? null : (costPct / 100) * t.salaryMonthly * 12, monthly: costPct === null ? null : (costPct / 100) * t.salaryMonthly, rule: "Take the full employer match: it can return 50% to 100% on the money, more than the interest on most debt. Some guides put high-interest debt first; reorder the steps if you agree.", detail: costPct === null ? "Needs the match formula and a salary line." : costPct === 0 ? "Already contributing enough for the full match." : `Contribute ${r2(costPct)} more percentage points of salary (pre-tax).` };
    },
    high_interest_debt: () => {
      const hi = p.debts.filter((d) => d.aprPct >= p.highInterestAprPct && d.balance > 0);
      return { remaining: sum(hi.map((d) => d.balance)), monthly: null, rule: `Debt at or above ${p.highInterestAprPct}% APR (a setting) costs more than typical long-run investment returns.`, detail: hi.length ? `${hi.map((d) => `${d.name} (${d.aprPct}%)`).join(", ")}.` : "No debt at or above the threshold in your inputs." };
    },
    full_fund: () => {
      if (!p.household) need("household", "Sets 3, 6 or 9 months of essentials.");
      const target = p.household ? essentials * MONTHS_BY_HOUSEHOLD[p.household] : null;
      return { remaining: target === null ? null : Math.max(0, target - cash), monthly: null, rule: "3 to 6 months of essential expenses is common; the 3/6/9 rule scales by household: single 3, partner or dependents 6, sole or irregular earner 9.", detail: target === null ? "Needs your household type." : `Target ${r2(target)} (${MONTHS_BY_HOUSEHOLD[p.household!]} months), saved ${r2(cash)}.` };
    },
    roth_hsa: () => {
      let room = 0;
      const parts: string[] = [];
      if (p.filing && p.magi !== null) { const l = rothLimit(limits, limitIra(limits, p.age), p.filing, p.magi); room += Math.max(0, l - (p.ytd.ira ?? 0)); parts.push(`Roth IRA room ${r2(Math.max(0, l - (p.ytd.ira ?? 0)))}`); } else need("filing, magi", "Roth IRA eligibility.");
      if (p.hsaCoverage && p.hsaCoverage !== "none") { const l = limitHsa(limits, p.hsaCoverage, p.age); const left2 = Math.max(0, l - (p.ytd.hsa ?? t.hsaMonthly * (+today.slice(5, 7)))); room += left2; parts.push(`HSA room ${r2(left2)}`); } else if (p.hsaCoverage === null) need("hsaCoverage", "HSA eligibility.");
      return { remaining: room, monthly: room / monthsLeft, rule: "Roth IRA and HSA, if eligible (tax-advantaged accounts with annual limits).", detail: parts.join("; ") || "Not enough information." };
    },
    raise_401k: () => {
      const lim = limit401k(limits, p.age);
      const ytd = p.ytd.contrib401k ?? t.contrib401kMonthly * (+today.slice(5, 7));
      const room = Math.max(0, lim - ytd - t.contrib401kMonthly * (monthsLeft - 1));
      return { remaining: room, monthly: room / monthsLeft, rule: "Raise 401(k) contributions toward the annual limit, after the steps above.", detail: `Limit ${lim}, year to date ${r2(ytd)}, and you're on pace to add ${r2(t.contrib401kMonthly * (monthsLeft - 1))} more at the current rate.` };
    },
    taxable: () => ({ remaining: null, monthly: null, rule: "Taxable investing and other goals with whatever remains.", detail: "Everything left after the steps above." }),
  };

  for (const id of p.planOrder) {
    const c = calc[id]();
    // steps with a monthly cost (match, Roth/HSA, 401k) are limited by it; others take as much as is still needed
    const want = id === "taxable" ? left : c.monthly ?? (c.remaining ?? 0);
    const alloc = id === "essentials" ? 0 : Math.min(left, Math.max(0, want));
    left -= alloc;
    const done = c.remaining !== null && c.remaining <= 0.005;
    steps.push({ step: id, label: PLAN_STEP_LABELS[id], status: id === "essentials" ? (surplus >= 0 ? "covered" : "shortfall") : id === "taxable" ? (alloc > 0 ? "receiving the rest" : "nothing left") : done ? "done" : c.remaining === null ? "needs input" : alloc >= want - 0.005 ? "funded this month" : "partly funded", remaining_to_goal: c.remaining === null ? null : r2(c.remaining), allocation_this_month: r2(alloc), what: c.detail, rule: c.rule });
  }
  return envelope("planning_waterfall", env, { month, order: p.planOrder.map((s) => PLAN_STEP_LABELS[s]) }, [
    "Surplus = this month's take-home minus this month's total budget (which includes savings categories already budgeted, so those are not counted again).",
    "Each month the surplus goes to the first unfinished step in your order; steps with a monthly cost (match, Roth/HSA, 401k) take only that cost, others take what they still need.",
    "The order is yours to change. Published frameworks agree on the broad sequence but differ on details (for example match before or after high-interest debt).",
    "Beyond the match, the right amount depends on the steps above, your cash flow and your taxes: treat the figures as options and trade-offs, not a single answer.",
  ], missing, { take_home: r2(t.pay.take_home), budget: r2(budget), surplus: r2(surplus), unallocated: r2(left), steps });
}

export const ANALYST_FUNCTIONS = {
  savings_rate: savingsRate, cash_flow_forecast: cashFlowForecast, recurring_detector: recurringDetector, subscription_audit: subscriptionAudit,
  anomaly_finder: anomalyFinder, emergency_fund_target: emergencyFundTarget, runway, debt_payoff_planner: debtPayoffPlanner, utilization,
  match_gap: matchGap, contribution_room: contributionRoom, retirement_projection: retirementProjection, net_worth: netWorth,
  allocation_drift: allocationDrift, fee_drag: feeDrag, goal_planner: goalPlanner, sinking_funds: sinkingFunds, paycheck_analyzer: paycheckAnalyzer,
  planning_waterfall: planningWaterfall,
} as const;
