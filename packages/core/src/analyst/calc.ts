/** Plain financial math, no database. Everything the tools compute that isn't a sum over transactions. */

/** Level monthly payment on `principal` over `months` at an annual rate (as a fraction, e.g. 0.05). */
export function pmt(principal: number, annualRate: number, months: number): number {
  if (months <= 0) return principal;
  const r = annualRate / 12;
  return r === 0 ? principal / months : (principal * r) / (1 - (1 + r) ** -months);
}

/** Monthly deposit needed to reach `target` in `months` from `start`, with monthly compounding at `annualRate`. */
export function monthlyToReach(target: number, start: number, annualRate: number, months: number): number {
  if (months <= 0) return Math.max(0, target - start);
  const r = annualRate / 12;
  const grown = start * (1 + r) ** months;
  if (target <= grown) return 0;
  return r === 0 ? (target - start) / months : ((target - grown) * r) / ((1 + r) ** months - 1);
}

/** Balance after `months` of monthly deposits (end of month) with monthly compounding. */
export function futureValue(start: number, monthlyDeposit: number, annualRate: number, months: number): number {
  const r = annualRate / 12;
  if (r === 0) return start + monthlyDeposit * months;
  return start * (1 + r) ** months + (monthlyDeposit * ((1 + r) ** months - 1)) / r;
}

export interface DebtIn {
  name: string;
  balance: number;
  apr: number; // fraction
  minPayment: number;
}

export interface PayoffResult {
  strategy: "avalanche" | "snowball";
  months: number;
  totalInterest: number;
  totalPaid: number;
  /** false when the monthly budget doesn't even cover the minimums plus interest (never pays off). */
  feasible: boolean;
  order: Array<{ name: string; paidOffInMonth: number }>;
}

/**
 * Month-by-month payoff. Each month: add interest, pay every minimum, then put all remaining budget on the target debt
 * (highest APR for avalanche, smallest balance for snowball). Freed-up minimums roll into the budget automatically
 * because the budget is the fixed total.
 */
export function simulatePayoff(debts: readonly DebtIn[], monthlyBudget: number, strategy: "avalanche" | "snowball", maxMonths = 1200): PayoffResult {
  const d = debts.filter((x) => x.balance > 0).map((x) => ({ ...x, bal: x.balance, done: 0 }));
  const minTotal = d.reduce((a, x) => a + x.minPayment, 0);
  const out: PayoffResult = { strategy, months: 0, totalInterest: 0, totalPaid: 0, feasible: monthlyBudget + 1e-9 >= minTotal, order: [] };
  if (!d.length) return out;
  if (!out.feasible) return out;
  let month = 0;
  while (d.some((x) => x.bal > 0.005) && month < maxMonths) {
    month++;
    for (const x of d) if (x.bal > 0) {
      const i = x.bal * (x.apr / 12);
      x.bal += i;
      out.totalInterest += i;
    }
    let budget = monthlyBudget;
    for (const x of d) if (x.bal > 0) {
      const p = Math.min(x.bal, x.minPayment, budget);
      x.bal -= p;
      budget -= p;
      out.totalPaid += p;
    }
    const open = d.filter((x) => x.bal > 0.005).sort((a, b) => (strategy === "avalanche" ? b.apr - a.apr || a.bal - b.bal : a.bal - b.bal || b.apr - a.apr));
    for (const x of open) {
      if (budget <= 0) break;
      const p = Math.min(x.bal, budget);
      x.bal -= p;
      budget -= p;
      out.totalPaid += p;
    }
    for (const x of d) if (x.bal <= 0.005 && !x.done) {
      x.done = month;
      x.bal = 0;
      out.order.push({ name: x.name, paidOffInMonth: month });
    }
  }
  out.months = month;
  if (d.some((x) => x.bal > 0.005)) out.feasible = false; // hit the cap
  return out;
}

/** Add `months` to a yyyy-mm-dd date's month, returning yyyy-mm. */
export function addMonths(isoDate: string, months: number): string {
  const t = +isoDate.slice(0, 4) * 12 + (+isoDate.slice(5, 7) - 1) + months;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

export function monthsBetween(fromIso: string, toIso: string): number {
  return (+toIso.slice(0, 4) - +fromIso.slice(0, 4)) * 12 + (+toIso.slice(5, 7) - +fromIso.slice(5, 7));
}

export const median = (a: readonly number[]): number => {
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length === 0 ? 0 : s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
