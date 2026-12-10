import { describe, expect, it } from "vitest";
import { addMonths, futureValue, median, monthlyToReach, monthsBetween, pmt, simulatePayoff } from "../src/analyst/calc";
import { LIMITS_2026, limit401k, limitHsa, limitIra, limitsFor, rothLimit } from "../src/analyst/limits";

describe("calc", () => {
  it("pmt matches the standard loan formula", () => {
    expect(pmt(10000, 0.06, 24)).toBeCloseTo(443.21, 2); // textbook value
    expect(pmt(1200, 0, 12)).toBe(100);
    expect(pmt(500, 0.1, 0)).toBe(500);
  });
  it("future value and monthly-to-reach are inverses", () => {
    const fv = futureValue(1000, 200, 0.05, 36);
    expect(fv).toBeCloseTo(1000 * (1 + 0.05 / 12) ** 36 + 200 * (((1 + 0.05 / 12) ** 36 - 1) / (0.05 / 12)), 6);
    expect(monthlyToReach(fv, 1000, 0.05, 36)).toBeCloseTo(200, 6);
    expect(monthlyToReach(500, 1000, 0.05, 12)).toBe(0); // already there
    expect(monthlyToReach(1200, 0, 0, 12)).toBe(100);
    expect(futureValue(100, 10, 0, 5)).toBe(150);
  });
  it("a single debt pays off in the amortization schedule's length with the same interest", () => {
    const payment = pmt(5000, 0.12, 20);
    const r = simulatePayoff([{ name: "c", balance: 5000, apr: 0.12, minPayment: payment }], payment, "avalanche");
    expect(r.months).toBe(20);
    expect(r.totalInterest).toBeCloseTo(payment * 20 - 5000, 1);
    expect(r.feasible).toBe(true);
  });
  it("avalanche costs no more interest than snowball; both order payoffs; an unaffordable budget is infeasible", () => {
    const debts = [{ name: "small", balance: 500, apr: 0.1, minPayment: 25 }, { name: "big", balance: 5000, apr: 0.24, minPayment: 100 }, { name: "mid", balance: 2000, apr: 0.15, minPayment: 50 }];
    const a = simulatePayoff(debts, 500, "avalanche");
    const s = simulatePayoff(debts, 500, "snowball");
    expect(a.totalInterest).toBeLessThanOrEqual(s.totalInterest);
    expect(s.order[0]!.name).toBe("small"); // snowball clears the smallest balance first
    expect(a.order.map((o) => o.name)).toHaveLength(3);
    expect(a.totalPaid).toBeCloseTo(7500 + a.totalInterest, 1);
    expect(simulatePayoff(debts, 100, "avalanche").feasible).toBe(false); // below the 175 minimums
    expect(simulatePayoff([{ name: "x", balance: 10000, apr: 0.3, minPayment: 10 }], 10, "snowball", 50).feasible).toBe(false); // interest outruns payments
    expect(simulatePayoff([], 100, "avalanche")).toMatchObject({ months: 0, feasible: true });
  });
  it("date helpers", () => {
    expect(addMonths("2026-11-15", 3)).toBe("2027-02");
    expect(monthsBetween("2026-10-01", "2027-03-31")).toBe(5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });
});

describe("limits", () => {
  it("applies catch-ups by age and the Roth phase-out", () => {
    expect(limit401k(LIMITS_2026, 35)).toBe(24_500);
    expect(limit401k(LIMITS_2026, 52)).toBe(32_500);
    expect(limit401k(LIMITS_2026, 61)).toBe(35_750);
    expect(limit401k(LIMITS_2026, 64)).toBe(32_500);
    expect(limitIra(LIMITS_2026, 50)).toBe(8_600);
    expect(limitHsa(LIMITS_2026, "family", 56)).toBe(9_750);
    expect(rothLimit(LIMITS_2026, 7_500, "single", 150_000)).toBe(7_500);
    expect(rothLimit(LIMITS_2026, 7_500, "single", 160_500)).toBe(3_750);
    expect(rothLimit(LIMITS_2026, 7_500, "single", 170_000)).toBe(0);
    expect(rothLimit(LIMITS_2026, 7_500, "mfj", 247_000)).toBe(3_750);
  });
  it("flags stale limits when the year moves on", () => {
    expect(limitsFor(2026)).toMatchObject({ stale: false });
    expect(limitsFor(2027)).toMatchObject({ stale: true, limits: { year: 2026 } });
  });
});
