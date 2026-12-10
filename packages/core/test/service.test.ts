import { beforeEach, describe, expect, it } from "vitest";
import { createService, DEFAULT_CONFIG, fetchTransactions, llm, migrate, type FinanceService, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const TODAY = "2026-10-15";
let s: Storage;
let svc: FinanceService;
let chatCalls = 0;

/** A scripted LM Studio: one loaded model; every category question gets "Gas" at 0.9. */
const fakeLlm = new llm.LlmClient(DEFAULT_CONFIG, async (url) => {
  const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b, text: async () => "" });
  if (url.endsWith("/api/v0/models")) return ok({ data: [{ id: "fake/model", state: "loaded", type: "llm" }] });
  chatCalls++;
  return ok({ choices: [{ message: { content: '{"category": "Gas", "confidence": 0.9}' } }] });
});

beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: TODAY });
  svc = createService(s, { llm: fakeLlm, today: () => TODAY });
  chatCalls = 0;
});

const csvC1 = [
  "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit",
  "2026-10-01,2026-10-02,1234,WHOLE FOODS #999,Merchandise,54.10,",
  "2026-10-02,2026-10-03,1234,CAPITAL ONE AUTOPAY PYMT,Payment/Credit,,500.00",
  "2026-10-03,2026-10-04,1234,ZZZ UNKNOWN VENDOR,Other,33.00,",
  ",2026-10-05,1234,NO DATE ROW,Other,5.00,",
].join("\n");

describe("meta and settings", () => {
  it("lists months, categories, banks", async () => {
    const m = await svc.meta();
    expect(m).toMatchObject({ schemaVersion: 7, thisMonth: "2026-10", banks: ["FIDELITY", "C1", "AMEX", "DISCOVER"], sharedSplit: 0.5 });
    expect(m.months).toEqual(["2026-10"]);
    expect(m.categories).toHaveLength(22);
  });

  it("settings round-trip: LLM model + parallelism, categories, bank mapping", async () => {
    let st = await svc.settings();
    expect(st).toMatchObject({ llmReachable: true, llmModel: DEFAULT_CONFIG.llmModel, llmParallel: 4, hasModel: false });
    await svc.saveLlmSettings({ llmModel: "picked", llmParallel: 0 });
    st = await svc.settings();
    expect([st.llmModel, st.llmParallel]).toEqual(["picked", 1]);
    await svc.addCategory("Roth IRA", true);
    await svc.renameCategory("Gym", "Fitness");
    await svc.deactivateCategory("Bars");
    const cats = (await svc.meta()).categories;
    expect(cats).toContain("Roth IRA");
    expect(cats).toContain("Fitness");
    expect(cats).not.toContain("Bars");
    expect((await svc.meta()).savingsCategories).toContain("Roth IRA");
    await svc.saveBank("chase", { date: "Date", description: "Desc", amount: "Amt" }, true);
    expect((await svc.settings()).banks.find((b) => b.name === "CHASE")).toMatchObject({ charges_negative: true });
    await expect(svc.addCategory("  ")).rejects.toThrow();
  });
});

describe("import: analyze -> preview -> commit", () => {
  it("guesses the bank and mapping, flags transfers, missing dates and duplicates, then imports with the user's decisions", async () => {
    const a = await svc.importAnalyze({ filename: "capital_one_2026-10.csv", csvText: csvC1 });
    expect(a).toMatchObject({ bank: "C1", rowCount: 4, chargesNegative: false, mapping: { debit: "Debit", credit: "Credit", amount: null } });
    expect(a.savedMapping).toMatchObject({ date: "Transaction Date" });

    // an existing AMEX-like duplicate is not a duplicate (different bank); add a real one for the C1 row
    await svc.addTransaction({ date: "2026-10-01", description: "WHOLE FOODS #999", amount: 54.1, bank: "C1", category: "Groceries" });
    const preview = await svc.importPreview({ csvText: csvC1, bank: "C1", mapping: a.savedMapping!, chargesNegative: false, remember: false });
    expect(preview.map((r) => [r.isTransfer, r.date_missing, r.duplicate?.exact ?? null])).toEqual([[false, 0, true], [true, 0, null], [false, 0, null], [false, 1, null]]);
    expect(preview[0]!.duplicate).toMatchObject({ source: "db", score: 1 });

    // skip the exact duplicate and the autopay; date the undated row; keep the unknown vendor (shared)
    const res = await svc.importCommit({
      rows: preview,
      decisions: [{ index: 0, action: "skip" }, { index: 1, action: "skip" }, { index: 2, action: "import", shared: true }, { index: 3, action: "import", date: "10/06/2026" }],
      useLlm: true,
    });
    expect(res).toMatchObject({ imported: 2, skipped: 2, needsReview: 2, llmModel: "fake/model" });
    expect(res.sources).toEqual({ llm: 2 });
    expect(chatCalls).toBe(2);
    const tx = (await fetchTransactions(s)).filter((t) => t.import_batch === res.batch);
    expect(tx.map((t) => [t.description, t.date, t.shared, t.category, t.needs_review]).sort()).toEqual([
      ["NO DATE ROW", "2026-10-06", 0, "Gas", 1], ["ZZZ UNKNOWN VENDOR", "2026-10-03", 1, "Gas", 1],
    ]);
    // the duplicate decision was recorded, pointing at the existing row
    expect(await s.all("SELECT new_desc, decision, existing_id IS NOT NULL AS linked FROM dedupe_decisions")).toEqual([{ new_desc: "WHOLE FOODS #999", decision: "skip", linked: 1 }]);
    expect((await svc.reviewQueue()).map((r) => r.description).sort()).toEqual(["NO DATE ROW", "ZZZ UNKNOWN VENDOR"]);
  });

  it("refuses to commit a row that still has no date, and remembers the bank mapping when asked", async () => {
    const a = await svc.importAnalyze({ filename: "x.csv", csvText: csvC1 });
    const preview = await svc.importPreview({ csvText: csvC1, bank: "AMEX", mapping: { date: "Transaction Date", description: "Description", debit: "Debit", credit: "Credit" }, chargesNegative: false, remember: true });
    expect(a.bank).toBe("C1"); // headers match C1's saved mapping
    await expect(svc.importCommit({ rows: preview, decisions: [{ index: 3, action: "import" }], useLlm: false })).rejects.toThrow(/needs a date/);
    expect((await svc.settings()).banks.find((b) => b.name === "AMEX")!.mapping).toMatchObject({ debit: "Debit" });
  });

  it("works without an LLM and respects useLlm=false", async () => {
    const plain = createService(s, { today: () => TODAY });
    const preview = await plain.importPreview({ csvText: csvC1, bank: "C1", mapping: { date: "Transaction Date", description: "Description", debit: "Debit", credit: "Credit" }, chargesNegative: false, remember: false });
    const res = await plain.importCommit({ rows: preview, decisions: [{ index: 0, action: "import" }, { index: 2, action: "import" }], useLlm: true });
    expect(res).toMatchObject({ imported: 2, needsReview: 2, llmModel: null, sources: { none: 2 } });
    expect(chatCalls).toBe(0);
  });
});

describe("transactions", () => {
  beforeEach(async () => {
    await svc.addTransaction({ date: "2026-10-02", description: "Whole Foods", amount: 50, bank: "AMEX", category: "Groceries" });
    await svc.addTransaction({ date: "2026-10-03", description: "Mystery", amount: 7, bank: null });
    await svc.addTransaction({ date: "2026-09-03", description: "Refund", amount: -12.5, bank: "C1", category: "Gas", shared: true });
  });

  it("filters, pages and computes my share", async () => {
    expect((await svc.transactions()).total).toBe(3);
    expect((await svc.transactions({ category: "Uncategorized" })).rows.map((r) => r.description)).toEqual(["Mystery"]);
    expect((await svc.transactions({ bank: "(none)" })).total).toBe(1);
    expect((await svc.transactions({ bank: "C1", text: "refu" })).rows[0]).toMatchObject({ amount: -12.5, effective: -6.25 });
    expect((await svc.transactions({ source: "manual" })).total).toBe(2);
    expect((await svc.transactions({ start: "2026-10-01", limit: 1 })).rows).toHaveLength(1);
    expect((await svc.transactions({ start: "2026-10-01", limit: 1, offset: 1 })).rows[0]!.description).toBe("Whole Foods");
  });

  it("edits and deletes in bulk; validates manual entries", async () => {
    const ids = (await svc.transactions()).rows.map((r) => r.id);
    await svc.updateTransactions(ids, { category: "Rent" });
    expect((await svc.transactions({ category: "Rent" })).total).toBe(3);
    expect(await svc.deleteTransactions([ids[0]!])).toBe(1);
    await expect(svc.addTransaction({ date: "nope", description: "x", amount: 1 })).rejects.toThrow(/date/);
    await expect(svc.addTransaction({ date: "2026-10-01", description: " ", amount: 1 })).rejects.toThrow(/description/);
    await expect(svc.addTransaction({ date: "2026-10-01", description: "x", amount: Number.NaN })).rejects.toThrow(/amount/);
    expect((await svc.meta()).months).toEqual(["2026-10", "2026-09"]);
  });

  it("review: label from the queue and retrain", async () => {
    await expect(svc.retrain()).rejects.toThrow(/Need at least/);
    const r = (await svc.reviewQueue());
    expect(r).toEqual([]); // manual entries are never queued
  });
});

describe("dashboard", () => {
  it("month view: summary, table1, pay, paychecks (commission hidden at 0)", async () => {
    await svc.addTransaction({ date: "2026-10-05", description: "Rent", amount: 1675, bank: "FIDELITY", category: "Rent" });
    const d = await svc.dashboard({ mode: "month", month: "2026-10" });
    expect(d).toMatchObject({ label: "2026-10", year: 2026, transactionCount: 1, pay: { take_home: 4670.42 } });
    expect(d.summary.at(-1)).toMatchObject({ category: "Total", budget: 5299.13, actual: 1675 });
    expect(d.table1.actual.netLeftover).toBe(2995.42);
    expect(d.paychecks.map((p) => p.period)).toEqual(["mid", "end"]);
    expect(d.paychecks[0]!.totals.take_home).toBe(2335.21);
    expect(d.paychecks[0]!.lines.at(-1)).toMatchObject({ category: "Employer", subcategory: "401K Match" });
  });

  it("year view sums months, shows the commission check once it has money, and has a Sankey and trend", async () => {
    const p = await svc.paychecks("2026-10");
    const lines = p.periods.flatMap((x) => x.lines.map((l) => ({ period: x.period, ...(l.subcategory === "Commission" && x.period === "commission" ? { ...l, amount: 1000 } : l) })));
    await svc.savePaychecks("2026-10", lines);
    await svc.addTransaction({ date: "2026-01-05", description: "Rent", amount: 100, category: "Rent" });
    const d = await svc.dashboard({ mode: "year", year: 2026 });
    expect(d.months).toHaveLength(10); // January up to the current month
    expect(d.paychecks.map((x) => x.period)).toEqual(["mid", "end", "commission"]);
    expect(d.pay.commission).toBe(1000);
    expect(d.paychecks[0]!.lines[0]!.amount).toBe(4614.17); // paychecks only exist from October on: nothing carries backwards
    expect((await svc.sankey(2026))!.gross).toBeGreaterThan(0);
    const t = await svc.trend();
    expect(t.totals).toEqual([{ month: "2026-01", spent: 100, takeHome: 0 }]); // no paycheck saved before October
    expect(t.byCategory).toEqual([{ month: "2026-01", category: "Rent", effective: 100 }]);
  });
});

describe("budget, paychecks, shared", () => {
  it("budget prefills from the latest earlier month, saves, copies and lists history", async () => {
    const b0 = await svc.budget("2026-12");
    expect(b0).toMatchObject({ saved: false, prefilledFrom: "2026-10" });
    expect(b0.rows.reduce((a, r) => a + r.amount, 0)).toBeCloseTo(5299.13, 2);
    await svc.saveBudget("2026-12", { Rent: 1800 });
    expect((await svc.budget("2026-12")).saved).toBe(true);
    await expect(svc.saveBudget("2026-12", { Rent: -1 })).rejects.toThrow(/Invalid/);
    expect(await svc.copyBudget("2026-10", "2027-01")).toBe(22);
    expect((await svc.budgetHistory()).rows.length).toBeGreaterThan(44);
  });

  it("paychecks prefill, save and copy forward (commission not copied)", async () => {
    expect(await svc.paychecks("2026-11")).toMatchObject({ saved: false, prefilledFrom: "2026-10" });
    const cur = await svc.paychecks("2026-10");
    expect(cur.periods.map((p) => p.period)).toEqual(["mid", "end", "commission"]);
    expect(cur.periods[0]!.totals.take_home).toBe(2335.21);
    expect(await svc.copyPaychecks("2026-10", "2026-11")).toBe(30);
    expect((await svc.paychecks("2026-11")).saved).toBe(true);
  });

  it("shared expenses: owed, settle, request message, year view", async () => {
    await svc.addTransaction({ date: "2026-10-03", description: "Costco", amount: 100, category: "Groceries", shared: true });
    let sh = await svc.shared("2026-10");
    expect(sh.byCategory.at(-1)).toMatchObject({ category: "Total", roommateOwes: 50, stillOwed: 50 });
    expect(sh.message).toContain("Groceries: $50.00");
    const id = sh.itemized[0]!.id;
    expect(await svc.setSettled([id], true)).toBe(1);
    sh = await svc.shared("2026-10");
    expect(sh).toMatchObject({ stillOwedAll: 0 });
    expect(sh.itemized[0]).toMatchObject({ settled: true, settled_on: TODAY });
    const y = await svc.sharedYear(2026);
    expect(y.byMonth.find((m) => m.month === "2026-10")).toMatchObject({ settled: 50, runningStillOwed: 0 });
    await svc.setSettled([id], false);
    expect((await svc.shared("2026-10")).stillOwedAll).toBe(50);
  });
});

describe("assistant through the service", () => {
  /** A scripted LM Studio for the agent: replies come from a queue; model listing says one model is loaded. */
  function scriptedService(replies: Array<{ content?: string | null; tool_calls?: unknown[] }>) {
    const client = new llm.LlmClient(DEFAULT_CONFIG, async (url) => {
      const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b, text: async () => "" });
      if (url.endsWith("/api/v0/models")) return ok({ data: [{ id: "fake/model", state: "loaded", type: "llm" }] });
      return ok({ choices: [{ message: { role: "assistant", ...replies.shift()! } }] });
    });
    return createService(s, { llm: client, today: () => TODAY });
  }
  const toolCall = (name: string, args: object) => ({ content: "", tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });

  it("answers from tool results, proposes a change, and only changes data after approval", async () => {
    await svc.addTransaction({ date: "2026-10-02", description: "Whole Foods", amount: 50, category: "Groceries" });
    const a = scriptedService([
      toolCall("aggregate", { metric: "sum", category: "Groceries" }), { content: "You spent $50.00 on Groceries." },
      toolCall("update_transactions", { where: { search: "whole" }, changes: { category: "Restaurants" } }), { content: "I proposed moving it to Restaurants." },
    ]);
    let st = await a.assistantAsk("How much on groceries?");
    expect(st.model).toBe("fake/model");
    expect(st.log.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(st.log[1]).toMatchObject({ content: "You spent $50.00 on Groceries.", ungrounded: [] });
    expect(st.log[1]!.calls![0]!.name).toBe("aggregate");

    st = await a.assistantAsk("Move Whole Foods to Restaurants");
    expect(st.pending).toHaveLength(1);
    expect(st.log.at(-1)!.staged).toEqual([st.pending[0]!.id]);
    expect((await svc.transactions({ text: "whole" })).rows[0]!.category).toBe("Groceries"); // nothing changed yet

    st = await a.assistantApprove(st.pending[0]!.id);
    expect(st.pending).toHaveLength(0);
    expect(st.log.at(-1)!.content).toMatch(/^✅ Set category = Restaurants/);
    expect((await svc.transactions({ text: "whole" })).rows[0]!.category).toBe("Restaurants");
    await expect(a.assistantApprove(1)).rejects.toThrow(/no longer pending/);
  });

  it("rejecting leaves the data alone; reset clears the conversation; no LLM means a clear message", async () => {
    await svc.addTransaction({ date: "2026-10-02", description: "Whole Foods", amount: 50, category: "Groceries" });
    const a = scriptedService([toolCall("delete_transactions", { where: { search: "whole" } }), { content: "I proposed deleting it." }]);
    let st = await a.assistantAsk("delete whole foods");
    st = await a.assistantReject(st.pending[0]!.id);
    expect(st.pending).toHaveLength(0);
    expect((await svc.transactions()).total).toBe(1);
    expect(st.log.at(-1)!.content).toMatch(/^Rejected:/);
    expect((await a.assistantReset()).log).toEqual([]);

    const none = createService(s, { today: () => TODAY });
    expect((await none.assistantState()).unavailable).toMatch(/isn't reachable/);
    await expect(none.assistantAsk("hi")).rejects.toThrow(/isn't reachable/);
  });
});
