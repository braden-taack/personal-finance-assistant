import { beforeEach, describe, expect, it } from "vitest";
import { analyst, assistant, insertTransactions, migrate, replaceBudget, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const a = analyst;
const TODAY = "2026-10-15";
let s: Storage;
const env = (today = TODAY) => ({ s, today: () => today });
const close = (x: number, y: number, d = 2) => expect(x).toBeCloseTo(y, d);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const profile = (p: object) => a.saveProfile(s, p);
const tx = (date: string, description: string, amount: number, category: string, extra: object = {}) => ({ date, description, amount, bank: "AMEX", category, cat_source: "manual", ...extra });
const months = (from: string, n: number) => Array.from({ length: n }, (_, i) => a.addMonths(`${from}-01`, i));

beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: TODAY });
});

describe("profile", () => {
  it("defaults, normalizes and validates", async () => {
    expect(await a.loadProfile(s)).toMatchObject({ age: null, planOrder: [...a.PLAN_STEPS], highInterestAprPct: 8 });
    const p = await profile({ age: "35", household: "partner", accounts: [{ name: "Checking", kind: "cash", balance: "2500" }, { name: "", kind: "cash" }], planOrder: ["taxable", "match"], essentialCategories: ["Rent", "Rent", " Utilities "] });
    expect(p.age).toBe(35);
    expect(p.accounts).toEqual([{ name: "Checking", kind: "cash", balance: 2500 }]);
    expect(p.planOrder.slice(0, 2)).toEqual(["taxable", "match"]);
    expect(p.planOrder).toHaveLength(a.PLAN_STEPS.length); // steps left out are appended, never lost
    expect(p.essentialCategories).toEqual(["Rent", "Utilities"]);
    expect((await a.loadProfile(s)).age).toBe(35);
    await expect(profile({ matchCapPct: 150 })).rejects.toThrow(/between 0 and 100/);
    await expect(profile({ targetAllocation: { Stocks: 60, Bonds: 30 } })).rejects.toThrow(/add up to 100/);
    await expect(profile({ goals: [{ name: "House", target: 1, byDate: "soon" }] })).rejects.toThrow(/needs a date/);
    await expect(profile({ sinkingFunds: [{ name: "Gift", amount: 10, dueMonth: 13 }] })).rejects.toThrow(/due month/);
    await expect(profile({ debts: [{ name: "Card", balance: -5 }] })).rejects.toThrow(/isn't negative/);
  });
});

describe("paychecks-based tools (seeded paychecks: salary 4614.17 per check, 401K 968.98, match 968.98)", () => {
  it("match_gap: contribution is 21% of salary; captured under a 6% cap, a gap under a 25% cap", async () => {
    await profile({ matchRatePct: 50, matchCapPct: 6 });
    let r: R = await a.matchGap(env());
    close(r.current_contribution_pct, 21, 2);
    expect(r.full_match_captured).toBe(true);
    expect(r.extra_contribution_pct_needed).toBe(0);
    close(r.employer_match_full_monthly, 0.06 * 0.5 * 9228.34);
    expect(r.match_left_on_table_yearly).toBe(0);
    await profile({ matchRatePct: 100, matchCapPct: 25 });
    r = await a.matchGap(env());
    close(r.extra_contribution_pct_needed, 4, 1);
    close(r.match_left_on_table_monthly, 0.04 * 9228.34, 0);
    expect(r.assumptions.join(" ")).toMatch(/commission is excluded/);
    await profile({});
    r = await a.matchGap(env());
    expect(r.missing_inputs.map((m: R) => m.field)).toEqual(["matchRatePct, matchCapPct"]);
    expect(r.match_left_on_table_yearly).toBeUndefined();
  });

  it("contribution_room: limits with catch-ups, year-to-date from paychecks or an override, Roth phase-out", async () => {
    await profile({ age: 52, filing: "single", magi: 160_500, hsaCoverage: "family" });
    let r: R = await a.contributionRoom(env());
    const by = Object.fromEntries(r.accounts.map((x: R) => [x.account.split(" ")[0], x]));
    expect(by["401(k)/403(b)/457/TSP"].annual_limit).toBe(32_500); // 24,500 + 8,000 at 50+
    close(by["401(k)/403(b)/457/TSP"].contributed_ytd, 1937.96); // only October has paychecks saved
    close(by["401(k)/403(b)/457/TSP"].per_month_to_max, (32_500 - 1937.96) / 3);
    expect(by.Roth.annual_limit).toBe(4_300); // (7,500 + 1,100 catch-up) cut by the phase-out at 160,500
    expect(by.HSA.annual_limit).toBe(8_750);
    expect(r.limits_stale).toBe(false);
    expect(r.assumptions.join(" ")).toMatch(/not back-filled/);
    await profile({ age: 35, ytd: { contrib401k: 20_000, ira: 1_000 }, filing: "mfj", magi: 100_000, hsaCoverage: "none" });
    r = await a.contributionRoom(env());
    expect(r.accounts[0]).toMatchObject({ annual_limit: 24_500, contributed_ytd: 20_000, room_left: 4_500, per_month_to_max: 1_500 });
    expect(r.accounts[1]).toMatchObject({ annual_limit: 7_500, room_left: 6_500 });
    expect(r.accounts).toHaveLength(2);
    expect((await a.contributionRoom(env("2027-02-01"))).limits_stale).toBe(true);
    await profile({});
    expect((await a.contributionRoom(env())).missing_inputs.map((m: R) => m.field)).toEqual(["age", "filing, magi", "hsaCoverage"]);
  });

  it("paycheck_analyzer: effective tax rate, take-home share and a FICA check", async () => {
    const r: R = await a.paycheckAnalyzer(env());
    close(r.gross_monthly, 9228.34);
    close(r.taxes_monthly, 2 * (468.37 + 243.46 + 56.94 + 188.24 + 126.35));
    close(r.effective_tax_rate_pct, 23.48, 2);
    close(r.take_home_monthly, 4670.42);
    close(r.retirement_pretax_pct, 21, 2);
    expect(r.flags.some((f: string) => /Social Security is 5\.28%/.test(f))).toBe(true); // the seeded SS line is below 6.2% of gross
    expect(r.flags.some((f: string) => /Medicare/.test(f))).toBe(true);
    expect(r.deduction_breakdown.length).toBeGreaterThan(8);
    expect((await a.paycheckAnalyzer(env(), { month: "2020-01" })).missing_inputs).toHaveLength(1);
  });

  it("retirement_projection: compounds the current balance and contributions", async () => {
    await profile({ age: 35, retirementAge: 65, accounts: [{ name: "401k", kind: "retirement", balance: 50_000 }], expectedReturnPct: 6 });
    const r: R = await a.retirementProjection(env(), { returnsPct: [6], inflationPct: 2 });
    const monthly = 1937.96 + 1937.96;
    close(r.scenarios[0].balance_at_retirement, a.futureValue(50_000, monthly, 0.06, 360), 0);
    close(r.scenarios[0].in_todays_dollars, r.scenarios[0].balance_at_retirement / 1.02 ** 30, 0);
    close(r.total_contributions, monthly * 360, 0);
    expect((await a.retirementProjection(env())).scenarios.map((x: R) => x.annual_return_pct)).toEqual([4, 6, 8]);
    await profile({});
    expect((await a.retirementProjection(env())).missing_inputs.map((m: R) => m.field)).toEqual(["age, retirementAge", "accounts (kind retirement)"]);
  });
});

describe("spending-based tools", () => {
  it("savings_rate: liquid savings and retirement against take-home and gross", async () => {
    await insertTransactions(s, [tx("2026-10-05", "Transfer", 1000, "Investing")], "t");
    const r: R = await a.savingsRate(env("2026-11-15"), { months: 1 });
    expect(r.months).toHaveLength(1);
    close(r.rate_of_take_home_pct, (1000 / 4670.42) * 100);
    close(r.rate_of_gross_pct_employee_only, ((1000 + 1937.96) / 9228.34) * 100);
    close(r.rate_of_gross_pct_with_employer_match, ((1000 + 3875.92) / 9228.34) * 100);
  });

  it("emergency_fund_target and runway: from flagged essentials, household and balances", async () => {
    const rows = months("2026-07", 3).flatMap((m) => [tx(`${m}-03`, "Rent", 1500, "Rent"), tx(`${m}-05`, "Power", 100, "Utilities"), tx(`${m}-09`, "Dinner", 400, "Restaurants")]);
    await insertTransactions(s, rows, "t");
    await profile({ household: "partner", essentialCategories: ["Rent", "Utilities"], accounts: [{ name: "Savings", kind: "emergency", balance: 6_000 }, { name: "Checking", kind: "cash", balance: 2_000 }] });
    let r: R = await a.emergencyFundTarget(env("2026-10-15"), { monthlyContribution: 500 });
    expect(r.monthly_essentials).toBe(1600);
    expect(r.starter_fund).toMatchObject({ target: 1600, gap: 0, months_to_fund: 0 });
    expect(r.full_fund).toMatchObject({ months_of_essentials: 6, target: 9600, gap: 3600, months_to_fund: 8 });
    expect(r.missing_inputs).toEqual([]);
    r = await a.runway(env("2026-10-15"));
    expect(r).toMatchObject({ monthly_essentials: 1600, monthly_spending: 2000, months_covered_essentials: 5, months_covered_all_spending: 4 });
    await profile({ starterBasis: "deductible" });
    r = await a.emergencyFundTarget(env("2026-10-15"));
    expect(r.missing_inputs.map((m: R) => m.field)).toEqual(["essentialCategories", "household", "deductible"]);
    expect(r.starter_fund.target).toBeNull();
  });

  it("recurring_detector and subscription_audit: cadence, price change, annualized cost, ended subscriptions", async () => {
    const monthly = months("2026-04", 6).map((m, i) => tx(`${m}-12`, "NETFLIX.COM 8001", i === 5 ? 17.99 : 15.49, "Entertainment"));
    const weekly = Array.from({ length: 8 }, (_, i) => tx(new Date(Date.UTC(2026, 7, 3 + 7 * i)).toISOString().slice(0, 10), "GYM CLASS 77", 25, "Gym"));
    const ended = months("2026-01", 4).map((m) => tx(`${m}-02`, "OLD MAGAZINE", 9.99, "Entertainment"));
    const rent = months("2026-04", 6).map((m) => tx(`${m}-01`, "LANDLORD LLC RENT", 1500, "Rent"));
    const invest = months("2026-04", 6).map((m) => tx(`${m}-03`, "INVESTING TRANSFER", 200, "Investing"));
    const noise = [tx("2026-06-03", "RANDOM CAFE", 8, "Restaurants"), tx("2026-07-21", "RANDOM CAFE", 31, "Restaurants"), tx("2026-09-30", "RANDOM CAFE", 12, "Restaurants")];
    await insertTransactions(s, [...monthly, ...weekly, ...ended, ...rent, ...invest, ...noise], "t");
    const rec: R = await a.recurringDetector(env());
    const by = Object.fromEntries(rec.items.map((i: R) => [i.merchant, i]));
    expect(by["netflix com"]).toMatchObject({ cadence: "monthly", occurrences: 6, typical_amount: 15.49, last_amount: 17.99 });
    close(by["netflix com"].annualized_cost, 15.49 * 12);
    close(by["netflix com"].change_vs_earlier_pct, ((17.99 - 15.49) / 15.49) * 100);
    expect(by["gym class"]).toMatchObject({ cadence: "weekly", annualized_cost: 1300 });
    expect(by["random cafe"]).toBeUndefined(); // irregular gaps
    const audit: R = await a.subscriptionAudit(env());
    const nf = audit.items.find((i: R) => i.merchant === "netflix com");
    expect(nf.price_increase).toBe(true);
    expect(audit.items.find((i: R) => i.merchant === "old magazine").may_have_ended).toBe(true);
    expect(audit.items.some((i: R) => i.merchant === "gym class")).toBe(false); // weekly isn't a subscription cadence here
    expect(audit.price_increases).toBe(1);
    close(audit.monthly_cost, 15.49 + 9.99); // rent and the investing transfer are recurring but are not subscriptions
    expect(audit.excluded.map((e: R) => [e.merchant, e.reason]).sort()).toEqual([["investing transfer", "savings category"], ["landlord llc rent", "over $300 a month"]]);
    await profile({ essentialCategories: ["Rent"] });
    expect((await a.subscriptionAudit(env())).excluded.find((e: R) => e.category === "Rent").reason).toBe("essential category");
  });

  it("anomaly_finder: unusual amount, duplicate charge and a large first-time merchant", async () => {
    const groceries = Array.from({ length: 12 }, (_, i) => tx(`2026-0${(i % 9) + 1}-10`, `KROGER ${i}`, 50 + (i % 4) * 5, "Groceries"));
    const big = tx("2026-10-01", "COSTCO BULK PARTY", 420, "Groceries");
    const dupA = tx("2026-10-04", "SHELL OIL 12", 40, "Gas");
    const dupB = tx("2026-10-05", "SHELL OIL 12", 40, "Gas");
    await insertTransactions(s, [...groceries, big, dupA, dupB], "t");
    const r: R = await a.anomalyFinder(env(), { months: 3 });
    expect(r.unusual_amounts.map((x: R) => x.description)).toEqual(["COSTCO BULK PARTY"]);
    expect(r.unusual_amounts[0].times_median).toBeGreaterThan(5);
    expect(r.possible_duplicates).toHaveLength(1);
    expect(r.possible_duplicates[0]).toMatchObject({ amount: 40, bank: "AMEX" });
    expect(r.first_time_large.map((x: R) => x.description)).toContain("COSTCO BULK PARTY");
  });

  it("cash_flow_forecast: remaining pay minus remaining spend, with and without a cash balance", async () => {
    await insertTransactions(s, [tx("2026-10-02", "Rent", 1675, "Rent"), tx("2026-10-05", "Food", 100, "Groceries")], "t");
    let r: R = await a.cashFlowForecast(env("2026-10-10"));
    expect(r.missing_inputs).toHaveLength(1);
    expect(r.budget_based.projected_month_end_balance).toBeNull();
    close(r.remaining_take_home, 2 * 2335.21); // both regular paychecks are still to come on the 10th
    close(r.budget_based.remaining_spending, 5299.13 - 1675 - 100);
    await profile({ accounts: [{ name: "Checking", kind: "cash", balance: 3000 }] });
    r = await a.cashFlowForecast(env("2026-10-20"));
    close(r.remaining_take_home, 2335.21); // the mid-month check has landed
    close(r.budget_based.projected_month_end_balance, 3000 + 2335.21 - (5299.13 - 1675 - 100));
    expect(r.days_left).toBe(11);
    expect(r.run_rate_based.remaining_spending).toBeGreaterThan(0);
    expect((await a.cashFlowForecast(env("2026-10-31"))).remaining_take_home).toBe(0);
  });
});

describe("debt, net worth, investing, goals", () => {
  it("debt_payoff_planner and utilization", async () => {
    await profile({ debts: [{ name: "Visa", kind: "card", balance: 1500, aprPct: 24, minPayment: 45, limit: 5000 }, { name: "Car", kind: "loan", balance: 8000, aprPct: 5, minPayment: 250 }] });
    const r: R = await a.debtPayoffPlanner(env(), { extraPerMonth: 200 });
    expect(r.inputs.monthly_budget).toBe(495);
    const [av, sn] = r.strategies;
    expect(av.strategy).toBe("avalanche");
    expect(av.payoff_order[0].name).toBe("Visa"); // highest APR first
    expect(sn.payoff_order[0].name).toBe("Visa"); // also the smaller balance
    expect(r.interest_saved_by_avalanche).toBeGreaterThanOrEqual(0);
    expect(av.total_paid).toBeCloseTo(9500 + av.total_interest, 1);
    expect((await a.debtPayoffPlanner(env(), { extraPerMonth: -50 })).inputs.extra_per_month).toBe(0);
    const u: R = await a.utilization(env());
    expect(u.cards).toEqual([{ name: "Visa", balance: 1500, limit: 5000, utilization_pct: 30, pay_down_to_30pct: 0, pay_down_to_10pct: 1000 }]);
    expect(u.overall_utilization_pct).toBe(30);
    await profile({});
    expect((await a.debtPayoffPlanner(env())).missing_inputs).toHaveLength(1);
    expect((await a.utilization(env())).missing_inputs).toHaveLength(1);
  });

  it("net_worth, allocation_drift, fee_drag", async () => {
    await profile({
      accounts: [{ name: "Checking", kind: "cash", balance: 5000 }, { name: "401k", kind: "retirement", balance: 100_000 }], debts: [{ name: "Loan", kind: "loan", balance: 20_000, aprPct: 5, minPayment: 300 }],
      holdings: [{ name: "Total Market", assetClass: "Stocks", value: 70_000, expenseRatioPct: 0.5 }, { name: "Bond Fund", assetClass: "Bonds", value: 30_000, expenseRatioPct: 0.05 }], targetAllocation: { Stocks: 60, Bonds: 40 }, expectedReturnPct: 6,
    });
    const nw: R = await a.netWorth(env());
    expect(nw).toMatchObject({ assets: 105_000, liabilities: 20_000, net_worth: 85_000 });
    const d: R = await a.allocationDrift(env());
    expect(d.classes.find((c: R) => c.asset_class === "Stocks")).toMatchObject({ actual_pct: 70, target_pct: 60, drift_points: 10, rebalance_amount: -10_000 });
    expect(d.classes.find((c: R) => c.asset_class === "Bonds").rebalance_amount).toBe(10_000);
    expect(d.flagged).toEqual(["Stocks", "Bonds"]);
    const f: R = await a.feeDrag(env(), { years: 30 });
    expect(f.annual_fees_total).toBe(365); // 70,000 x 0.5% + 30,000 x 0.05%
    close(f.funds[0].cost_over_period_vs_baseline, 70_000 * (1.0595 ** 30 - 1.055 ** 30), 1);
    expect(f.funds[1].cost_over_period_vs_baseline).toBe(0);
    close(f.weighted_expense_ratio_pct, 0.365, 1);
    expect(f.assumptions.join(" ")).toMatch(/does not recommend any fund/);
  });

  it("goal_planner and sinking_funds", async () => {
    await profile({ goals: [{ name: "House", target: 12_000, byDate: "2027-10-15", saved: 0 }, { name: "Trip", target: 3_000, byDate: "2027-04-15", saved: 600, apyPct: 4 }, { name: "Late", target: 500, byDate: "2026-09-01", saved: 100 }], sinkingFunds: [{ name: "Car insurance", amount: 1200, dueMonth: 12 }, { name: "Registration", amount: 240, dueMonth: 10 }] });
    const g: R = await a.goalPlanner(env());
    expect(g.goals[0]).toMatchObject({ months_left: 12, monthly_needed: 1000 });
    close(g.goals[1].monthly_needed, a.monthlyToReach(3000, 600, 0.04, 6));
    expect(g.goals[2].past_due).toBe(true);
    const f: R = await a.sinkingFunds(env());
    expect(f.funds[0]).toMatchObject({ monthly_set_aside: 100, months_until_due: 2, balance_target_today: 1000 });
    expect(f.funds[1]).toMatchObject({ months_until_due: 12, balance_target_today: 0 }); // due this month: next one is a year away
    expect(f.total_monthly_set_aside).toBe(120);
  });
});

describe("planning_waterfall", () => {
  const setup = async (extra: object = {}) => {
    await replaceBudget(s, "2026-10", { Rent: 2000, Groceries: 400 }); // take-home 4670.42 vs budget 2400: surplus 2270.42
    await insertTransactions(s, months("2026-07", 3).flatMap((m) => [tx(`${m}-03`, "Rent", 1500, "Rent"), tx(`${m}-06`, "Food", 100, "Groceries")]), "t");
    await profile({ household: "single", essentialCategories: ["Rent", "Groceries"], accounts: [{ name: "Emergency", kind: "emergency", balance: 500 }], matchRatePct: 50, matchCapPct: 25, filing: "single", magi: 90_000, hsaCoverage: "none", age: 35, debts: [{ name: "Visa", kind: "card", balance: 1000, aprPct: 22, minPayment: 30 }], ...extra });
  };
  it("sends the surplus down the order, each step taking only what it needs", async () => {
    await setup();
    const r: R = await a.planningWaterfall(env());
    close(r.surplus, 2270.42);
    const st = Object.fromEntries(r.steps.map((x: R) => [x.step, x]));
    expect(r.steps.map((x: R) => x.step)).toEqual([...a.PLAN_STEPS]);
    expect(st.essentials.status).toBe("covered");
    expect(st.starter_fund).toMatchObject({ allocation_this_month: 1100, remaining_to_goal: 1100 }); // essentials 1600 avg: Rent 1500 + Groceries 100; saved 500
    close(st.starter_fund.remaining_to_goal, 1100);
    expect(st.starter_fund.status).toBe("funded this month");
    close(st.match.allocation_this_month, (4 / 100) * 9228.34, 0); // 25% cap - 21% current = 4 points of salary
    expect(st.high_interest_debt).toMatchObject({ remaining_to_goal: 1000 });
    expect(Math.round(r.unallocated)).toBeGreaterThanOrEqual(0);
    const total = r.steps.reduce((x: number, y: R) => x + y.allocation_this_month, 0);
    close(total + r.unallocated, r.surplus, 1);
    expect(st.taxable.status).toMatch(/receiving the rest|nothing left/);
  });
  it("respects a reordered plan (debt before the match) and a shortfall", async () => {
    await setup({ planOrder: ["essentials", "starter_fund", "high_interest_debt", "match", "full_fund", "roth_hsa", "raise_401k", "taxable"] });
    const r: R = await a.planningWaterfall(env());
    expect(r.steps.slice(0, 4).map((x: R) => x.step)).toEqual(["essentials", "starter_fund", "high_interest_debt", "match"]);
    expect(r.inputs.order[2]).toBe("High-interest debt");
    await replaceBudget(s, "2026-10", { Rent: 6000 });
    const s2: R = await a.planningWaterfall(env());
    expect(s2.steps[0].status).toBe("shortfall");
    expect(s2.steps.every((x: R) => x.allocation_this_month === 0)).toBe(true);
  });
  it("asks for what it can't know", async () => {
    await replaceBudget(s, "2026-10", { Rent: 100 });
    const r: R = await a.planningWaterfall(env());
    expect(r.missing_inputs.map((m: R) => m.field)).toEqual(expect.arrayContaining(["matchRatePct, matchCapPct", "household", "filing, magi", "hsaCoverage"]));
    expect(r.note).toMatch(/Not financial/);
  });
});

describe("the assistant can call them", () => {
  it("registers every tool, quotes assumptions, and rejects bad arguments", async () => {
    const ctx = new assistant.Context();
    await profile({ goals: [{ name: "Car", target: 6000, byDate: "2027-10-15", saved: 0 }] });
    const r: R = await assistant.runTool(ctx, "goal_planner", {}, env());
    expect(r.goals[0].monthly_needed).toBe(500);
    expect(r.assumptions.length).toBeGreaterThan(0);
    expect(r.missing_inputs).toEqual([]);
    expect((await assistant.runTool(ctx, "goal_planner", { bogus: 1 }, env())).error).toMatch(/Bad arguments for goal_planner/);
    expect((await assistant.runTool(ctx, "get_planning_inputs", {}, env())).inputs.goals).toHaveLength(1);
    expect((await assistant.runTool(ctx, "planning_waterfall", {}, env())).steps).toHaveLength(8);
    for (const name of Object.keys(a.ANALYST_FUNCTIONS)) expect(assistant.TOOLS).toHaveProperty(name);
  });
});

describe("service: planning", () => {
  it("saves the profile and returns an overview with the missing inputs collected once", async () => {
    const { createService } = await import("../src");
    const svc = createService(s, { today: () => TODAY });
    const before = await svc.planningOverview();
    const fields = before.missing.map((m) => m.field);
    expect(new Set(fields).size).toBe(fields.length);
    expect(fields).toContain("household");
    await svc.savePlanningProfile({ household: "single", age: "40", matchRatePct: 50, matchCapPct: 6 });
    const { profile, steps } = await svc.planningProfile();
    expect(profile).toMatchObject({ household: "single", age: 40 });
    expect(steps).toHaveLength(8);
    const after = await svc.planningOverview();
    expect(after.matchGap.full_match_captured).toBe(true);
    expect(after.missing.map((m) => m.field)).not.toContain("household");
    await expect(svc.savePlanningProfile({ matchCapPct: 500 })).rejects.toThrow(/between 0 and 100/);
  });
});
