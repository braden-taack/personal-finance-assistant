import { beforeEach, describe, expect, it } from "vitest";
import { analyst, assistant, catalog, insertTransactions, migrate, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const { CATALOG, validateCatalog, catalogView, catalogStatus } = catalog;
const TODAY = "2026-12-10";
let s: Storage;
const env = () => ({ s, today: () => TODAY });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: "2026-10-15" });
});

/** A small catalog with round numbers. */
const mini: catalog.Catalog = {
  version: 1, staleAfterDays: 30,
  rewardCategoryMap: { Restaurants: "dining", Groceries: "groceries", Gas: "gas" },
  entries: [
    { id: "b1", kind: "benchmark", name: "Ref 4.5%", asOf: "2026-12-01", source: "https://example.com/a", apyPct: 4.5 },
    { id: "b2", kind: "benchmark", name: "Promo 5%", asOf: "2026-12-01", source: "https://example.com/b", apyPct: 5, promo: true, conditions: "needs direct deposit" },
    { id: "s1", kind: "savings", name: "Big Min Savings", asOf: "2026-10-01", source: "https://example.com/c", apyPct: 4.8, minimum: 10000, monthlyFee: 0, insurer: "FDIC" },
    { id: "ib", kind: "ibond", name: "I bond", asOf: "2026-12-01", source: "https://example.com/d", fixedRatePct: 1, compositeRatePct: 4, purchaseLimitPerYear: 10000 },
    { id: "c1", kind: "card", name: "Flat 2%", asOf: "2026-12-01", source: "https://example.com/e", annualFee: 0, rewardUnit: "cashback", rewardsPct: { other: 2 } },
    { id: "c2", kind: "card", name: "Dining 4%", asOf: "2026-12-01", source: "https://example.com/f", annualFee: 95, rewardUnit: "points", rewardsPct: { dining: 4, groceries: 3, other: 1 } },
    { id: "c3", kind: "card", name: "Unknown multipliers", asOf: "2026-12-01", source: "https://example.com/g", annualFee: 95, incomplete: true, notes: "Multipliers not captured." },
  ],
};

describe("catalog data", () => {
  it("the shipped catalog is valid, sourced and dated", () => {
    expect(validateCatalog(CATALOG)).toEqual([]);
    expect(CATALOG.entries.length).toBeGreaterThan(3);
    expect(CATALOG.entries.every((e) => /^https:\/\//.test(e.source) && /^\d{4}-\d{2}-\d{2}$/.test(e.asOf))).toBe(true);
    const sapphire = CATALOG.entries.find((e) => e.id === "card-chase-sapphire-preferred")!;
    expect(sapphire.incomplete).toBe(true); // multipliers weren't captured, and the catalog says so instead of guessing
    expect(sapphire.rewardsPct).toBeUndefined();
  });

  it("validation catches bad entries", () => {
    const bad = { ...mini, staleAfterDays: 0, rewardCategoryMap: { X: "cars" as never }, entries: [
      mini.entries[0]!, { ...mini.entries[0]! }, { id: "x", kind: "savings" as const, name: "", asOf: "last week", source: "ftp://x" },
      { id: "i", kind: "ibond" as const, name: "i", asOf: "2026-01-01", source: "https://x" }, { id: "k", kind: "card" as const, name: "k", asOf: "2026-01-01", source: "https://x", annualFee: 0 },
      { id: "a", kind: "benchmark" as const, name: "a", asOf: "2026-01-01", source: "https://x", apyPct: 140 },
    ] };
    const errs = validateCatalog(bad).join("\n");
    for (const m of [/staleAfterDays/, /unknown reward category "cars"/, /b1: duplicate id/, /x: missing name/, /x: asOf must be a date/, /x: source must be a link/, /x: needs apyPct/, /i: needs fixedRatePct/, /k: needs rewardsPct/, /a: apyPct must be between/]) expect(errs).toMatch(m);
  });

  it("flags entries older than 30 days and reports the status", () => {
    const v = catalogView(TODAY, mini);
    expect(v.find((e) => e.id === "s1")).toMatchObject({ age_days: 70, stale: true });
    expect(v.find((e) => e.id === "b1")).toMatchObject({ age_days: 9, stale: false });
    expect(catalogStatus(TODAY, mini)).toMatchObject({ entries: 7, stale: ["s1"], oldest_as_of: "2026-10-01", newest_as_of: "2026-12-01" });
  });
});

describe("rate_compare and idle_cash_cost", () => {
  const withAccounts = () => analyst.saveProfile(s, { accounts: [{ name: "Checking", kind: "cash", balance: 20_000, apyPct: 0.1 }, { name: "Rainy day", kind: "emergency", balance: 5_000, apyPct: 4.5 }, { name: "401k", kind: "retirement", balance: 90_000 }] });

  it("computes extra interest per option with minimums, promos and sources", async () => {
    await withAccounts();
    const r: R = await analyst.rateCompare(env(), {}, mini);
    expect(r.accounts.map((a: R) => a.account)).toEqual(["Checking", "Rainy day"]); // retirement isn't liquid cash
    const chk = r.accounts[0];
    const by = Object.fromEntries(chk.options.map((o: R) => [o.id, o]));
    expect(by.s1.extra_interest_per_year).toBeCloseTo((20_000 * (4.8 - 0.1)) / 100, 2); // 940
    expect(by.s1.meets_minimum).toBe(true);
    expect(by.s1).toMatchObject({ stale: true, source: "https://example.com/c", as_of: "2026-10-01" });
    expect(by.b2).toMatchObject({ promotional: true, conditions: "needs direct deposit" });
    expect(chk.options[0].id).toBe("b2"); // sorted by the arithmetic, the label says it is promotional
    const rainy = r.accounts[1].options;
    expect(rainy.find((o: R) => o.id === "s1")).toMatchObject({ meets_minimum: false, extra_interest_per_year: 15 }); // 5,000 x 0.3%
    expect(rainy.find((o: R) => o.id === "b1").extra_interest_per_year).toBe(0);
    expect(r.i_bond).toMatchObject({ composite_rate_pct: 4, purchase_limit_per_year: 10000 });
    expect(r.assumptions.join(" ")).toMatch(/doesn't rank or recommend/);
    expect(r.missing_inputs).toEqual([]);
  });

  it("asks for balances and missing APYs instead of guessing", async () => {
    expect((await analyst.rateCompare(env(), {}, mini)).missing_inputs.map((m: R) => m.field)).toEqual(["accounts"]);
    await analyst.saveProfile(s, { accounts: [{ name: "Checking", kind: "cash", balance: 1000 }] });
    expect((await analyst.rateCompare(env(), {}, mini)).missing_inputs[0].field).toBe("accounts: Checking apyPct");
  });

  it("idle cash cost uses the highest non-promotional rate and never counts retirement money", async () => {
    await withAccounts();
    const r: R = await analyst.idleCashCost(env(), {}, mini);
    expect(r.inputs.reference.id).toBe("s1"); // 4.8% beats the 4.5% reference; the 5% promo is excluded
    expect(r.accounts[0]).toMatchObject({ account: "Checking", yearly_cost_vs_reference: 940 });
    expect(r.accounts[1]).toMatchObject({ account: "Rainy day", yearly_cost_vs_reference: 15, meets_reference_minimum: false });
    expect(r.total_yearly_cost).toBe(955);
    expect((await analyst.idleCashCost(env(), {}, { ...mini, entries: mini.entries.filter((e) => e.kind !== "benchmark" && e.kind !== "savings") })).missing_inputs.map((m: R) => m.field)).toContain("catalog");
  });
});

describe("card_rewards_optimizer", () => {
  it("runs 12 months of spending against each card, net of fees, and skips incomplete cards", async () => {
    // twelve complete months before December 2026: Dec 2025 .. Nov 2026
    const months = Array.from({ length: 12 }, (_, i) => analyst.addMonths("2025-12-01", i));
    const rows = months.flatMap((m) => [
      { date: `${m}-05`, description: "Dinner", amount: 100, category: "Restaurants", cat_source: "manual" },
      { date: `${m}-06`, description: "Groceries", amount: 200, category: "Groceries", cat_source: "manual" },
      { date: `${m}-07`, description: "Gadget", amount: 50, category: "Tech", cat_source: "manual" },
      { date: `${m}-08`, description: "Move money", amount: 1000, category: "Investing", cat_source: "manual" }, // savings: not card spend
    ]);
    await insertTransactions(s, rows, "t");
    const r: R = await analyst.cardRewardsOptimizer(env(), {}, mini);
    expect(r.inputs.annual_spend_by_reward_category).toEqual({ dining: 1200, groceries: 2400, gas: 0, travel: 0, other: 600 });
    const flat = r.cards.find((c: R) => c.id === "c1"), dining = r.cards.find((c: R) => c.id === "c2");
    expect(flat).toMatchObject({ annual_rewards: 84, net_of_annual_fee: 84 }); // 4,200 x 2%
    expect(dining.annual_rewards).toBe(126); // 1,200 x 4% + 2,400 x 3% + 600 x 1%
    expect(dining.net_of_annual_fee).toBe(31); // after the $95 fee
    expect(r.cards.map((c: R) => c.id)).toEqual(["c1", "c2"]); // ordered by arithmetic, not endorsed
    expect(r.skipped_incomplete.map((c: R) => c.id)).toEqual(["c3"]);
    // best card per category: dining 4%, groceries 3%, other 2% (flat) => 48 + 72 + 12 = 132 less the dining card's fee
    expect(r.best_card_per_category_combined).toMatchObject({ annual_rewards: 132, annual_fees: 95, net: 37 });
    expect(r.best_card_per_category_combined.cards_used.sort()).toEqual(["Dining 4%", "Flat 2%"]);
    expect(r.assumptions.join(" ")).toMatch(/don't recommend a card|doesn't recommend a card/);
  });

  it("uses the full amount charged, not my share, for shared expenses", async () => {
    await insertTransactions(s, [{ date: "2026-11-05", description: "Dinner", amount: 100, category: "Restaurants", cat_source: "manual", shared: 1 }], "t");
    const r: R = await analyst.cardRewardsOptimizer(env(), {}, mini);
    expect(r.inputs.months_of_spending).toBe(12);
    expect(r.inputs.annual_spend_by_reward_category.dining).toBe(100);
  });
});

describe("the assistant uses the catalog tools", () => {
  it("registers the four tools and the shipped catalog flows through them", async () => {
    const ctx = new assistant.Context();
    const o: R = await assistant.runTool(ctx, "catalog_overview", {}, env());
    expect(o.entries.length).toBe(CATALOG.entries.length);
    expect(o.status.stale_after_days).toBe(30);
    expect(o.entries.every((e: R) => e.source && e.as_of && typeof e.stale === "boolean")).toBe(true);
    for (const name of ["rate_compare", "idle_cash_cost", "card_rewards_optimizer"]) expect((await assistant.runTool(ctx, name, {}, env())).note).toMatch(/Not financial/);
    expect(assistant.systemPrompt("2026-12-10")).toMatch(/never recommend a product that isn't in the catalog/);
  });
});
