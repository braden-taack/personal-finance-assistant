import { describe, expect, it } from "vitest";
import { cleanDescription, daysBetween, isIsoDate, looksLikeTransfer, monthBounds, monthsOfYear, roundNumpy2, roundPy2, savingsRule, sumKahan, sumPairwise } from "../src";
import fixture from "./fixtures/rounding.json";
import sums from "./fixtures/sums.json";

describe("text helpers", () => {
  it("cleanDescription strips store numbers, dates and punctuation (classifier.clean)", () => {
    expect(cleanDescription("WHOLE FOODS #999 NYC")).toBe("whole foods nyc");
    expect(cleanDescription("SHELL OIL 5521 10/05/26")).toBe("shell oil");
    expect(cleanDescription("McDonald's  F1234")).toBe("mcdonald's f");
    expect(cleanDescription("NOODLES & CO")).toBe("noodles & co");
  });
  it("savingsRule maps investing/savings transfers; looksLikeTransfer flags card payments but not savings moves", () => {
    expect(savingsRule("Investing Transfer")).toBe("Investing");
    expect(savingsRule("SAVINGS  TRANSFER to x")).toBe("Savings");
    expect(savingsRule("Groceries")).toBeNull();
    expect(looksLikeTransfer("CAPITAL ONE AUTOPAY PYMT")).toBe(true);
    expect(looksLikeTransfer("TRANSFER FROM BROKERAGE")).toBe(true);
    expect(looksLikeTransfer("Investing Transfer")).toBe(false);
    expect(looksLikeTransfer("WHOLE FOODS")).toBe(false);
  });
  it("rounding matches pandas .round(2) and Python round() on every fixture value", () => {
    const badNumpy = fixture.filter((f) => roundNumpy2(f.x) !== f.numpy).map((f) => [f.x, roundNumpy2(f.x), f.numpy]);
    const badPy = fixture.filter((f) => roundPy2(f.x) !== f.py).map((f) => [f.x, roundPy2(f.x), f.py]);
    expect(badNumpy).toEqual([]);
    expect(badPy).toEqual([]);
    expect(Object.is(roundNumpy2(-0.001), 0)).toBe(true);
    expect(Object.is(roundPy2(-0.001), 0)).toBe(true);
    expect(roundPy2(Number.NaN)).toBeNaN();
  });
  it("pairwise sum reproduces numpy bit for bit; the group sum agrees with pandas to the last digit or two", () => {
    expect(sums.filter((c) => sumPairwise(c.values) !== c.pairwise)).toHaveLength(0);
    // pandas' groupby sum is a compensated sum whose exact association we don't reproduce on contrived inputs (it can
    // differ by one ulp, e.g. -8.024999999999999 vs -8.025). On the owner's real data, every month and year matched
    // Python with zero differences (see docs/decisions.md), so a tolerance is the honest check here.
    for (const c of sums) expect(Math.abs(sumKahan(c.values) - c.kahan)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(c.kahan)));
    const naive = (a: number[]) => a.reduce((x, y) => x + y, 0);
    expect(sums.some((c) => naive(c.values) !== c.pairwise)).toBe(true); // pairwise genuinely differs from left-to-right
  });
  it("date helpers", () => {
    expect(monthBounds("2026-10")).toEqual(["2026-10-01", "2026-10-31"]);
    expect(daysBetween("2026-10-04", "2026-10-01")).toBe(3);
    expect(daysBetween("2026-10-01", "2026-10-04")).toBe(-3);
    expect(daysBetween("2026-03-01", "2026-02-28")).toBe(1);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-02-28")).toBe(true);
    expect(monthsOfYear(2026, "2026-03-09")).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(monthsOfYear(2025, "2026-03-09")).toHaveLength(12);
  });
});
