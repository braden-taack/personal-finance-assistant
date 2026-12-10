import { beforeEach, describe, expect, it } from "vitest";
import { analyst, assistant, fetchTransactions, insertTransactions, migrate, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const { Context, runTool, applyAction, resolvePeriod, systemPrompt, calendarFacts, TOOLS } = assistant;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const TODAY = "2026-12-10"; // a Thursday
let s: Storage;
let ctx: InstanceType<typeof Context>;
const call = (name: string, args: R = {}, today = TODAY): Promise<R> => runTool(ctx, name, args, { s, today: () => today });
const apply = (i = 0) => applyAction(ctx.openActions()[i]!, { s, today: () => TODAY });
const tx = (date: string, description: string, amount: number, category: string, o: R = {}) => ({ date, description, amount, bank: "AMEX", category, cat_source: "manual", ...o });

beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: "2026-10-15" });
  ctx = new Context();
});

describe("resolve_period", () => {
  const r = (p: string, today = TODAY) => resolvePeriod(p, today)!;
  it("resolves months, years, weeks, quarters and rolling windows to exact dates", () => {
    expect(r("last month")).toMatchObject({ start_date: "2026-11-01", end_date: "2026-11-30", month: "2026-11", includes_today: false });
    expect(r("this month")).toMatchObject({ start_date: "2026-12-01", end_date: "2026-12-31", month: "2026-12", includes_today: true });
    expect(r("this month").note).toMatch(/still in progress/);
    expect(r("last year")).toMatchObject({ start_date: "2025-01-01", end_date: "2025-12-31", year: 2025, months: expect.arrayContaining(["2025-01", "2025-12"]) });
    expect(r("year to date")).toMatchObject({ start_date: "2026-01-01", end_date: "2026-12-10", year: null });
    expect(r("YTD").months).toHaveLength(12);
    expect(r("this week")).toMatchObject({ start_date: "2026-12-07", end_date: "2026-12-13" });
    expect(r("last week")).toMatchObject({ start_date: "2026-11-30", end_date: "2026-12-06" });
    expect(r("yesterday")).toMatchObject({ start_date: "2026-12-09", end_date: "2026-12-09" });
    expect(r("last quarter")).toMatchObject({ start_date: "2026-07-01", end_date: "2026-09-30", label: "Q3 2026" });
    expect(r("this quarter")).toMatchObject({ start_date: "2026-10-01", end_date: "2026-12-31" });
    expect(r("Q1 2025")).toMatchObject({ start_date: "2025-01-01", end_date: "2025-03-31" });
    expect(r("q2")).toMatchObject({ start_date: "2026-04-01", end_date: "2026-06-30" });
    expect(r("last 30 days")).toMatchObject({ start_date: "2026-11-11", end_date: "2026-12-10" });
    expect(r("past 2 weeks")).toMatchObject({ start_date: "2026-11-27", end_date: "2026-12-10" });
    const six = r("last 6 months");
    expect(six).toMatchObject({ start_date: "2026-06-01", end_date: "2026-11-30" });
    expect(six.months).toHaveLength(6);
    expect(six.note).toMatch(/current month is not included/);
    expect(r("2025-03")).toMatchObject({ month: "2025-03", end_date: "2025-03-31" });
    expect(r("2024")).toMatchObject({ year: 2024 });
  });
  it("understands month names, picking the most recent past one when no year is given", () => {
    expect(r("october")).toMatchObject({ month: "2026-10" });
    expect(r("Aug 2025")).toMatchObject({ month: "2025-08" });
    expect(r("december")).toMatchObject({ month: "2026-12", includes_today: true });
    const early = r("december", "2026-02-15");
    expect(early).toMatchObject({ month: "2025-12" });
    expect(early.note).toMatch(/most recent past December/);
    expect(r("last quarter", "2026-02-15")).toMatchObject({ start_date: "2025-10-01", end_date: "2025-12-31" });
    expect(r("last month", "2026-01-05")).toMatchObject({ month: "2025-12" });
    expect(r("leap")).toBeNull();
    expect(r("") ?? null).toBeNull();
  });
  it("is a tool that explains what it understands when it can't resolve", async () => {
    expect((await call("resolve_period", { phrase: "the day after tomorrow" })).error).toMatch(/Try: today, yesterday/);
    expect((await call("resolve_period", { phrase: "last month" })).start_date).toBe("2026-11-01");
  });
  it("the system prompt carries the calendar facts and the my_share default", () => {
    expect(calendarFacts(TODAY)).toBe("this month = 2026-12; last month = 2026-11; the month before last = 2026-10; this year = 2026; last year = 2025; year to date = 2026-01-01 to 2026-12-10; last 30 days = 2funnel".replace("2funnel", "2026-11-10 to 2026-12-10; last 12 months = 2025-12-01 to 2026-12-10"));
    const p = systemPrompt(TODAY);
    expect(p).toContain("last month = 2026-11");
    expect(p).toMatch(/never "last month"|never \"last month\"/);
    expect(p).toMatch(/Use my_share \(the default/);
    expect(p).toMatch(/Do not narrow the time range/);
    expect(systemPrompt("2027-01-03")).toContain("last month = 2026-12");
  });
});

describe("compare_periods", () => {
  it("totals, difference, percent change and the biggest category moves", async () => {
    await insertTransactions(s, [
      tx("2026-11-03", "Kroger", 100, "Groceries"), tx("2026-11-04", "Landlord", 1000, "Rent"),
      tx("2026-12-02", "Kroger", 150, "Groceries"), tx("2026-12-03", "Landlord", 1000, "Rent"), tx("2026-12-05", "Shell", 40, "Gas"),
    ], "t");
    const r = await call("compare_periods", { period_a: "last month", period_b: "this month" });
    expect(r).toMatchObject({ higher: "2026-12", difference_b_minus_a: 90, percent_change: 8.2, field: "my_share" });
    expect(r.period_a).toMatchObject({ label: "2026-11", total: 1100, transactions: 2, in_progress: false });
    expect(r.period_b).toMatchObject({ label: "2026-12", total: 1190, in_progress: true });
    expect(r.biggest_category_changes.map((c: R) => [c.category, c.change])).toEqual([["Groceries", 50], ["Gas", 40], ["Rent", 0]]);
    expect(r.note).toMatch(/not like for like/);
    const same = await call("compare_periods", { period_a: "2026-11", period_b: "2026-11" });
    expect(same).toMatchObject({ higher: "same", difference_b_minus_a: 0 });
    expect((await call("compare_periods", { period_a: "nonsense", period_b: "2026-11" })).error).toMatch(/period_a/);
    expect((await call("compare_periods", { period_a: "2026-11" })).error).toMatch(/Bad arguments/);
  });
  it("uses my share by default and the full amount on request", async () => {
    await insertTransactions(s, [tx("2026-11-03", "Dinner", 100, "Restaurants", { shared: 1 }), tx("2026-12-03", "Dinner", 60, "Restaurants", { shared: 1 })], "t");
    expect((await call("compare_periods", { period_a: "2026-11", period_b: "2026-12" })).period_a.total).toBe(50);
    expect((await call("compare_periods", { period_a: "2026-11", period_b: "2026-12", field: "full_amount_before_split" })).period_a.total).toBe(100);
  });
});

describe("income_summary and list_imports", () => {
  it("income by month with carry-forward and totals", async () => {
    const r = await call("income_summary");
    expect(r.months_covered).toBe(12);
    expect(r.months.slice(0, 9).every((m: R) => m.take_home === 0)).toBe(true); // paychecks don't carry backwards
    expect(r.months.slice(9).map((m: R) => m.take_home)).toEqual([4670.42, 4670.42, 4670.42]);
    expect(r.totals.take_home).toBeCloseTo(14011.26, 2);
    expect((await call("income_summary", { months: 2 })).months.map((m: R) => m.month)).toEqual(["2026-11", "2026-12"]);
  });
  it("lists import batches newest first with their kind and what still needs review", async () => {
    await insertTransactions(s, [tx("2026-11-01", "a", 1, "Gas"), tx("2026-11-02", "b", 2, "Gas", { needs_review: 1 })], "2026-12-01-abc123");
    await insertTransactions(s, [tx("2026-12-01", "c", 3, "Gas", { bank: "C1" })], "plaid-2026-12-09");
    await insertTransactions(s, [tx("2026-12-02", "d", 4, "Gas")], "manual-2026-12-10");
    const r = await call("list_imports", { limit: 5 });
    expect(r.batches.map((b: R) => [b.kind, b.rows])).toEqual(expect.arrayContaining([["CSV import", 2], ["bank sync (Plaid)", 1], ["manual entry", 1]]));
    const csv = r.batches.find((b: R) => b.kind === "CSV import");
    expect(csv).toMatchObject({ still_need_review: 1, first_transaction_date: "2026-11-01", last_transaction_date: "2026-11-02", banks: ["AMEX"] });
    expect((await call("list_imports", { limit: 1 })).batches).toHaveLength(1);
  });
});

describe("new write tools are staged, validated and applied only on approval", () => {
  it("add_transaction", async () => {
    const before = (await fetchTransactions(s)).length;
    const r = await call("add_transaction", { date: "2026-12-09", description: "Coffee", amount: 4.5, bank: "amex", category: "restaurants" });
    expect(r).toMatchObject({ status: "pending_user_approval", rows_affected: 1 });
    expect(r.preview[0]).toMatchObject({ bank: "AMEX", category: "Restaurants" }); // names matched to the real ones
    expect(await fetchTransactions(s)).toHaveLength(before);
    expect(await apply()).toEqual([true, "Added 1 transaction."]);
    const added = (await fetchTransactions(s))[0]!;
    expect(added).toMatchObject({ description: "Coffee", amount: 4.5, bank: "AMEX", category: "Restaurants", cat_source: "manual", import_batch: "assistant-2026-12-10" });
    expect((await call("add_transaction", { date: "soon", description: "x", amount: 1 })).error).toMatch(/real date/);
    expect((await call("add_transaction", { date: "2026-12-09", description: " ", amount: 1 })).error).toMatch(/description/);
    expect((await call("add_transaction", { date: "2026-12-09", description: "x", amount: "abc" })).error).toMatch(/number/);
    expect((await call("add_transaction", { date: "2026-12-09", description: "x", amount: 1, category: "Moon" })).error).toMatch(/Valid categor/);
    expect((await call("add_transaction", { date: "2026-12-09", description: "Refund", amount: -12 })).preview[0].amount).toBe("-12.00");
  });

  it("set_planning_inputs merges validated values and never touches accounts or debts", async () => {
    await analyst.saveProfile(s, { accounts: [{ name: "Checking", kind: "cash", balance: 100 }] });
    const r = await call("set_planning_inputs", { changes: { age: 35, household: "single", essentialCategories: ["rent", "Utilities"] } });
    expect(r).toMatchObject({ status: "pending_user_approval", rows_affected: 3 });
    expect(r.preview.find((p: R) => p.input === "essentialCategories").value).toBe("none -> Rent, Utilities");
    expect((await analyst.loadProfile(s)).age).toBeNull(); // not applied yet
    expect(await apply()).toEqual([true, "Saved 3 planning input(s)."]);
    const p = await analyst.loadProfile(s);
    expect(p).toMatchObject({ age: 35, household: "single", essentialCategories: ["Rent", "Utilities"] });
    expect(p.accounts).toHaveLength(1);
    expect((await call("set_planning_inputs", { changes: { matchCapPct: 500 } })).error).toMatch(/between 0 and 100/);
    expect((await call("set_planning_inputs", { changes: { accounts: [] } })).error).toMatch(/Planning page/);
    expect((await call("set_planning_inputs", { changes: { essentialCategories: ["Moon"] } })).error).toMatch(/Valid categor/);
    expect((await call("set_planning_inputs", { changes: {} })).error).toMatch(/at least one/);
  });

  it("update_transactions can set a partial shared amount, and clear it", async () => {
    await insertTransactions(s, [tx("2026-12-02", "Dinner", 80, "Restaurants", { shared: 1 })], "t");
    const id = (await fetchTransactions(s))[0]!.id;
    expect((await call("update_transactions", { ids: [id], changes: { shared_amount: 40 } })).preview[0].shared_amount).toBe("none -> 40.0");
    await apply();
    expect((await fetchTransactions(s))[0]).toMatchObject({ shared: 1, shared_amount: 40 });
    await call("update_transactions", { ids: [id], changes: { shared_amount: null } });
    await apply(); // the first action is applied, so the new one is now the only open action
    expect((await fetchTransactions(s))[0]!.shared_amount).toBeNull();
    expect((await call("update_transactions", { ids: [id], changes: { shared_amount: -5 } })).error).toMatch(/negative/);
    expect((await call("update_transactions", { ids: [id], changes: { shared_amount: "lots" } })).error).toMatch(/number/);
  });
});

describe("analyst envelopes lead with the answer", () => {
  it("headline numbers come before the long assumptions list; missing inputs come first when there are any", async () => {
    const sub = await call("subscription_audit");
    const keys = Object.keys(sub);
    expect(keys.indexOf("monthly_cost")).toBeLessThan(keys.indexOf("assumptions"));
    expect(keys.at(-1)).toBe("note");
    const emergency = await call("emergency_fund_target");
    expect(Object.keys(emergency).indexOf("missing_inputs")).toBeLessThan(Object.keys(emergency).indexOf("monthly_essentials"));
  });
});

describe("tool coverage", () => {
  it("has all the tools, with valid schemas", () => {
    expect(Object.keys(TOOLS)).toHaveLength(48);
    for (const n of ["resolve_period", "compare_periods", "income_summary", "list_imports", "add_transaction", "set_planning_inputs"]) expect(TOOLS).toHaveProperty(n);
    expect(TOOLS.add_transaction!.write && TOOLS.set_planning_inputs!.write).toBe(true);
    expect(TOOLS.compare_periods!.write).toBe(false);
  });
});

describe("field naming steers small models to my_share", () => {
  it("advertises my_share and full_amount_before_split, accepts the old 'amount', and rejects anything else", async () => {
    const enumOf = (n: string) => TOOLS[n]!.parameters.properties.field.enum;
    for (const n of ["aggregate", "trend", "compare_periods"]) expect(enumOf(n)).toEqual(["my_share", "full_amount_before_split"]);
    expect(TOOLS.aggregate!.parameters.properties.field.description).toMatch(/OMIT this argument/);
    await insertTransactions(s, [tx("2026-11-03", "Dinner", 100, "Restaurants", { shared: 1 })], "t");
    const by = async (field?: string) => (await call("aggregate", { metric: "sum", month: "2026-11", ...(field ? { field } : {}) })).overall.value;
    expect(await by()).toBe(50);
    expect(await by("my_share")).toBe(50);
    expect(await by("full_amount_before_split")).toBe(100);
    expect(await by("amount")).toBe(100); // still accepted
    expect((await call("aggregate", { metric: "sum", field: "gross" })).error).toMatch(/full_amount_before_split/);
    expect(TOOLS.budget_vs_actual!.parameters.properties.year.description).toMatch(/this year/);
    expect(systemPrompt(TODAY)).toMatch(/whole year.*pass year to budget_vs_actual/s);
  });
});
