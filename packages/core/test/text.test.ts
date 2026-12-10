import { describe, expect, it } from "vitest";
import { cleanDescription, daysBetween, isIsoDate, looksLikeTransfer, monthBounds, monthsOfYear, round2, savingsRule } from "../src";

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
  it("round2 rounds on the decimal value and never returns -0", () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(2335.2100000000005)).toBe(2335.21);
    expect(Object.is(round2(-0.001), 0)).toBe(true);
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
