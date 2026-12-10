/** Ported from tests/agent_test.py: read tools against hand-computed numbers, staged writes, grounding, and the agent loop. */
import { beforeAll, describe, expect, it } from "vitest";
import { assistant, fetchReviewQueue, fetchTransactions, getCategories, insertTransactions, llm, migrate, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const { Context, runTool, applyAction, rejectAction, schemas, TOOLS, Agent, checkGrounding, textToolCalls } = assistant;
const TODAY = "2026-10-15";
const M = "2026-10";
const PREV = "2026-09";
const close = (a: number, b: number) => Math.abs(a - b) < 0.005;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;

let s: Storage;
let ctx: InstanceType<typeof Context>;
const env = () => ({ s, today: () => TODAY });
const call = (name: string, args: R = {}): Promise<R> => runTool(ctx, name, args, env());

const tx = (date: string, description: string, amount: number, category: string, o: R = {}) => ({ date, description, amount, bank: o.bank ?? "AMEX", category, cat_source: o.source ?? "manual", needs_review: o.review ?? 0, shared: o.shared ?? 0 });

beforeAll(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: TODAY });
  await insertTransactions(s, [
    tx(`${PREV}-03`, "KROGER 1", 100, "Groceries"), tx(`${PREV}-10`, "KROGER 2", 50, "Groceries"), tx(`${PREV}-12`, "CHIPOTLE", 20, "Restaurants"),
    tx(`${M}-01`, "KROGER 3", 80, "Groceries"), tx(`${M}-02`, "SHARED DINNER", 60, "Restaurants", { shared: 1 }), tx(`${M}-03`, "MYSTERY SHOP", 12.5, "Bars", { source: "llm", review: 1 }),
  ], "test");
  ctx = new Context();
});

describe("read tools match hand computation", () => {
  it("aggregate", async () => {
    let r = await call("aggregate", { metric: "sum", category: "Groceries" });
    expect(close(r.overall.value, 230) && r.overall.count === 3).toBe(true);
    r = await call("aggregate", { metric: "sum", group_by: "category", month: M });
    const groups = Object.fromEntries(r.groups.map((g: R) => [g.group, g.value]));
    expect(close(groups.Restaurants, 30)).toBe(true); // shared $60 counts at 50%
    expect(close(groups.Groceries, 80) && close(groups.Bars, 12.5)).toBe(true);
    r = await call("aggregate", { metric: "sum", field: "amount", category: "Restaurants", month: M });
    expect(close(r.overall.value, 60)).toBe(true);
    r = await call("aggregate", { metric: "max", category: "Groceries" });
    expect(r.overall.transaction.description).toBe("KROGER 1");
    expect(close(r.overall.value, 100)).toBe(true);
    expect(close((await call("aggregate", { metric: "avg", category: "Groceries" })).overall.value, 230 / 3)).toBe(true);
    expect(close((await call("aggregate", { metric: "min", category: "Groceries" })).overall.value, 50)).toBe(true);
    expect((await call("aggregate", { metric: "median", category: "Groceries" })).overall.value).toBe(80);
    expect((await call("aggregate", { metric: "count", group_by: "bank" })).groups[0].count).toBe(6);
    expect((await call("aggregate", { metric: "sum", category: "Gas" })).note).toMatch(/No transactions match/);
    const byMonth = await call("aggregate", { metric: "sum", group_by: "month" });
    expect(byMonth.groups.map((g: R) => g.group)).toEqual([PREV, M]); // months in order, not by value
  });

  it("query_transactions, trend", async () => {
    let r = await call("query_transactions", { category: "Groceries", sort_by: "amount", limit: 2 });
    expect([r.matching_rows, r.returned_rows, r.rows[0].amount]).toEqual([3, 2, 100]);
    expect(close(r.total_amount, 230)).toBe(true);
    r = await call("query_transactions", { sort_by: "description", descending: false, limit: 1 });
    expect(r.rows[0].description).toBe("CHIPOTLE");
    r = await call("trend", { category: "Groceries" });
    expect(r.months.map((m: R) => m.value)).toEqual([150, 80]);
    expect(close(r.stats.mean_per_month, 115)).toBe(true);
    expect(r.last_month_partial).toBe(true);
    expect(r.note).toMatch(/in progress/);
    expect(r.stats.direction).toMatch(/not enough months/);
    r = await call("trend", { group_by: "category" });
    expect(new Set(r.categories.map((c: R) => c.category))).toEqual(new Set(["Groceries", "Restaurants", "Bars"]));
  });

  it("budget_vs_actual, budgets, paychecks, shared, review queue, overview", async () => {
    let r = await call("budget_vs_actual", { month: M });
    const bva = Object.fromEntries(r.categories.map((c: R) => [c.category, c]));
    expect(close(bva.Restaurants.actual, 30) && "Rent" in bva).toBe(true);
    expect(close(r.total.difference, r.total.budget - r.total.actual)).toBe(true);
    const over = r.categories.filter((c: R) => c.over_budget);
    expect(r.categories_over_budget).toBe(over.length);
    expect(close(r.total_overspent, -over.reduce((a: number, c: R) => a + c.difference, 0))).toBe(true);
    expect(Object.keys(r.table1.Actual)).toEqual(["401k Saved", "Liquid Saved", "Net Leftover"]);
    r = await call("list_review_queue");
    expect([r.total_in_queue, r.rows[0].suggested_category]).toEqual([1, "Bars"]);
    r = await call("shared_summary", { month: M });
    expect(close(r.month_total.roommate_owes, 30) && close(r.still_owed_all_months, 30)).toBe(true);
    expect((await call("get_budget", { month: M })).total).toBeGreaterThan(0);
    expect((await call("get_paychecks", { month: M })).month_take_home).toBeGreaterThan(0);
    const ov = await call("get_overview");
    expect(ov.transactions.count).toBe(6);
    expect(ov.review_queue_count).toBe(1);
    expect(ov.categories.map((c: R) => c.name)).toContain("Rent");
    expect(ov.today).toBe(TODAY);
  });
});

describe("errors the model can recover from", () => {
  it("explains what was wrong", async () => {
    expect((await call("aggregate", { metric: "sum", category: "Groceryes" })).error).toMatch(/Valid categor/);
    expect((await call("aggregate", { metric: "sum", colour: "red" })).error).toMatch(/Unknown filter/);
    expect((await call("budget_vs_actual", { month: "March" })).error).toMatch(/yyyy-mm/);
    expect((await call("hack_database")).error).toMatch(/Unknown tool/);
    expect((await call("update_transactions", { ids: [999], changes: { category: "Gas" } })).error).toMatch(/No transaction with id/);
    expect((await call("delete_transactions", { where: { kind: "all" } })).error).toMatch(/at least one real filter/);
    expect((await call("update_transactions", { where: { search: "zzzz" }, changes: { category: "Gas" } })).error).toMatch(/No transactions match/);
    expect((await call("budget_vs_actual", { bogus: 1 })).error).toMatch(/Bad arguments for budget_vs_actual.*Expected parameters/);
    expect((await call("aggregate", {})).error).toMatch(/Bad arguments/); // metric is required
    expect((await runTool(ctx, "aggregate", "nope", env())).error).toMatch(/must be a JSON object/);
    expect((await call("aggregate", { metric: "mode" })).error).toMatch(/metric must be one of/);
  });
});

describe("writes are staged, never applied until approved", () => {
  it("update, dedupe, apply once", async () => {
    const before = JSON.stringify(await fetchTransactions(s));
    const args = { where: { search: "kroger" }, changes: { category: "Fast Food" } };
    const r = await call("update_transactions", args);
    expect([r.status, r.rows_affected]).toEqual(["pending_user_approval", 3]);
    expect((await call("update_transactions", args)).action_id).toBe(r.action_id);
    expect(ctx.openActions()).toHaveLength(1); // asking twice doesn't queue twice
    expect(JSON.stringify(await fetchTransactions(s))).toBe(before); // database untouched
    const [ok, msg] = await applyAction(ctx.pending[0]!, env());
    expect(ok && msg.includes("3")).toBe(true);
    expect(new Set((await fetchTransactions(s)).filter((t) => t.description.includes("KROGER")).map((t) => t.category))).toEqual(new Set(["Fast Food"]));
    expect((await applyAction(ctx.pending[0]!, env()))[0]).toBe(false); // can't apply twice
  });

  it("confirm_review, set_budget (keeps inherited amounts), paycheck line, categories, delete", async () => {
    const q = (await fetchReviewQueue(s))[0]!;
    expect((await call("confirm_review", { items: [{ id: q.id }] })).status).toBe("pending_user_approval");
    await applyAction(ctx.openActions()[0]!, env());
    expect(await fetchReviewQueue(s)).toHaveLength(0);
    expect((await call("list_review_queue")).total_in_queue).toBe(0);

    const NEXT = "2027-01";
    let r = await call("set_budget", { month: NEXT, amounts: { Groceries: 999 } });
    expect(r.preview[0].budget.endsWith("999.00")).toBe(true);
    await applyAction(ctx.openActions()[0]!, env());
    const nb = Object.fromEntries((await call("get_budget", { month: NEXT })).categories.map((c: R) => [c.category, c.amount]));
    const old = Object.fromEntries((await call("get_budget", { month: M })).categories.map((c: R) => [c.category, c.amount]));
    expect(nb.Groceries).toBe(999);
    expect(nb.Rent).toBe(old.Rent);
    expect((await call("set_budget", { month: NEXT, amounts: { Moon: 5 } })).error).toMatch(/Unknown category/);
    expect((await call("set_budget", { month: NEXT, amounts: { Rent: -1 } })).error).toMatch(/can't be negative/);

    r = await call("set_paycheck_line", { month: M, period: "mid", category: "FED Taxes", subcategory: "Withholding", amount: 500 });
    expect(r.preview[0]).toHaveProperty("take_home_of_this_paycheck");
    await applyAction(ctx.openActions()[0]!, env());
    const fed = (await call("get_paychecks", { month: M })).paychecks.mid.lines.filter((l: R) => l.subcategory === "Withholding" && l.category === "FED Taxes");
    expect(fed[0].amount).toBe(500);
    expect((await call("set_paycheck_line", { month: M, period: "mid", category: "X", subcategory: "Y", amount: 1 })).error).toMatch(/Existing lines/);

    await call("manage_category", { action: "add", name: "Pets", is_savings: false });
    await applyAction(ctx.openActions()[0]!, env());
    expect(await getCategories(s)).toContain("Pets");
    await call("manage_category", { action: "rename", name: "Pets", new_name: "Pet Care" });
    await applyAction(ctx.openActions()[0]!, env());
    const cats = await getCategories(s);
    expect(cats).toContain("Pet Care");
    expect(cats).not.toContain("Pets");
    expect((await call("manage_category", { action: "add", name: "pet care" })).error).toMatch(/already exists/);

    const all = await fetchTransactions(s);
    await call("delete_transactions", { ids: [all[0]!.id] });
    await applyAction(ctx.openActions()[0]!, env());
    expect(await fetchTransactions(s)).toHaveLength(all.length - 1);
    expect((await call("update_transactions", { ids: [all[1]!.id], changes: { amount: "abc" } })).error).toMatch(/number/);
  });

  it("rejecting leaves the data alone; budget/paycheck copy and retrain are staged too", async () => {
    const r = await call("copy_budget_forward", { from_month: M, to_month: "2028-02" });
    const action = ctx.pending.find((a) => a.id === r.action_id)!;
    rejectAction(action);
    expect(action.status).toBe("rejected");
    expect((await applyAction(action, env()))[0]).toBe(false);
    expect((await call("get_budget", { month: "2028-02" })).saved_for_this_month).toBe(false); // rejected: nothing was copied
    expect((await call("copy_budget_forward", { from_month: "1999-01", to_month: "2028-02" })).error).toMatch(/No budget is saved/);
    expect((await call("copy_paychecks_forward", { from_month: M, to_month: "2028-02" })).status).toBe("pending_user_approval");
    expect((await call("retrain_classifier")).status).toBe("pending_user_approval");
    const a = ctx.openActions().find((x) => x.tool === "retrain_classifier")!;
    const [ok, msg] = await applyAction(a, env());
    expect(ok).toBe(false); // six transactions are too few to train on, so the approved action fails, and says why
    expect(msg).toMatch(/Need at least 20 labeled rows/);
    expect(a.status).toBe("failed");
  });
});

describe("grounding check", () => {
  const ev = [JSON.stringify({ total: 1234.56, pct: 0.12, date: "2026-03-15", rows: 7 })];
  it("accepts figures that appear in the evidence at the precision shown, and flags the rest", () => {
    expect(checkGrounding("You spent $1,234.56 on 2026-03-15 (about $1,234.6, 12%).", ev)).toEqual([]);
    expect(checkGrounding("You spent $1,300.00.", ev)).toEqual(["$1,300.00"]);
    expect(checkGrounding("That was on 2026-04-01.", ev)).toEqual(["2026-04-01"]);
    expect(checkGrounding("1. Groceries\n2. Rent\nYou have 3 items.", ev)).toEqual([]);
    expect(checkGrounding("Up 45%.", ev)).toEqual(["45%"]);
    expect(checkGrounding("Budget of $500", [...ev, "set the budget to 500"])).toEqual([]);
    // typographic hyphens must not hide a date or a negative number from the check
    expect(checkGrounding("That was on 2026\u201104\u201101.", ev)).toEqual(["2026-04-01"]);
    expect(checkGrounding("That was on 2026\u201303\u201315.", ev)).toEqual([]);
    expect(checkGrounding("Down \u2212$300.00 and \u2013$41.67.", ev)).toEqual(["-$300.00", "-$41.67"]);
  });
});

// ---------------------------------------------------------------- agent loop with a scripted LLM
function scripted(replies: R[]) {
  const seen: R[][] = [];
  const chat = async (messages: readonly R[]) => {
    seen.push(messages.map((m) => ({ ...m })));
    return replies.shift()!;
  };
  return Object.assign(chat, { seen });
}
const toolCall = (name: string, args: R) => ({ role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });
const say = (content: string) => ({ role: "assistant", content });
const newAgent = (replies: R[]) => {
  const chat = scripted(replies);
  return { ag: new Agent("fake", chat as never, env()), chat };
};

describe("agent loop", () => {
  it("a grounded answer goes through, with its tool calls recorded", async () => {
    const { ag } = newAgent([toolCall("aggregate", { metric: "sum", category: "Fast Food", month: PREV }), say("You spent $150.00 on Groceries.")]);
    const t = await ag.ask("How much on groceries last month?");
    expect(t.answer).toBe("You spent $150.00 on Groceries.");
    expect(t.ungrounded).toEqual([]);
    expect(t.calls[0]!.name).toBe("aggregate");
    expect(close((t.calls[0]!.result as R).overall.value, 150)).toBe(true);
  });

  it("an invented figure is sent back, then the corrected answer is accepted", async () => {
    const { ag, chat } = newAgent([toolCall("aggregate", { metric: "sum", category: "Fast Food", month: PREV }), say("You spent $175.00 on Groceries."), say("You spent $150.00 on Groceries.")]);
    const t = await ag.ask("How much on groceries last month?");
    expect(t.answer).toBe("You spent $150.00 on Groceries.");
    expect(t.ungrounded).toEqual([]);
    expect(chat.seen.at(-1)!.some((m) => m.role === "user" && String(m.content).includes("$175.00"))).toBe(true); // the model was told what was wrong
  });

  it("an answer it can never ground is shown with the warning attached", async () => {
    const { ag } = newAgent([say("You spent $999.99."), say("You spent $999.99."), say("You spent $999.99.")]);
    expect((await ag.ask("How much?")).ungrounded).toEqual(["$999.99"]);
  });

  it("text-form tool calls, reasoning blocks, unknown tools and a proposed write", async () => {
    const txt = '<think>hmm</think><tool_call>{"name": "update_transactions", "arguments": {"where": {"search": "chipotle"}, "changes": {"category": "Fast Food"}}}</tool_call>';
    const { ag } = newAgent([say(txt), say("<think>x</think>I proposed recategorizing 1 transaction.")]);
    const t = await ag.ask("Chipotle is fast food");
    expect((t.calls[0]!.result as R).status).toBe("pending_user_approval");
    expect(ag.ctx.openActions()).toHaveLength(1);
    expect(t.staged).toHaveLength(1);
    expect(t.answer).toBe("I proposed recategorizing 1 transaction.");
    expect(t.ungrounded).toEqual([]);
    expect((await fetchTransactions(s)).find((x) => x.description === "CHIPOTLE")!.category).toBe("Restaurants"); // nothing changed
    ag.note("Action 1 was approved and applied. Updated 1 transaction(s).");
    expect(String(ag.messages.at(-1)!.content).startsWith("[app notice]")).toBe(true);

    const b = newAgent([toolCall("nope", {}), say("I can't do that.")]);
    const t2 = await b.ag.ask("do something");
    expect((t2.calls[0]!.result as R).error).toMatch(/Unknown tool/);
    expect(t2.answer).toBe("I can't do that.");
    expect(textToolCalls('<tool_call>{"name":"x","parameters":{"a":1}}</tool_call><tool_call>not json</tool_call>')).toHaveLength(1);
  });

  it("old tool output is dropped from history on the next question; LLM failure is reported, not thrown", async () => {
    const { ag, chat } = newAgent([toolCall("get_overview", {}), say("ok"), say("fine")]);
    await ag.ask("one");
    await ag.ask("two");
    expect(chat.seen.at(-1)!.filter((m) => m.role === "tool").every((m) => String(m.content).includes("omitted"))).toBe(true);
    const broken = new Agent("fake", async () => { throw new llm.LLMError("offline"); }, env());
    const t = await broken.ask("hi");
    expect(t.error).toBe("offline");
    expect(t.answer).toMatch(/couldn't reach/);
  });

  it("a self-computed total is rejected, then an empty reply: the user still gets the first answer, flagged, plus a note for the model", async () => {
    const { ag } = newAgent([toolCall("get_overview", {}), say("You have 3 things worth $1,483.78 in total."), { role: "assistant", content: "", reasoning_content: "hmm" }, say("")]);
    const t = await ag.ask("total?");
    expect(t.answer.startsWith("You have 3")).toBe(true);
    expect(t.ungrounded).toEqual(["$1,483.78"]);
    expect(t.events.some((e) => e.includes("empty reply"))).toBe(true);
    expect(String(ag.messages.at(-1)!.content)).toContain("[app notice] About your previous answer");
  });

  it("an empty reply followed by a real one is recovered; all-empty gives an honest message", async () => {
    expect((await newAgent([say(""), say("Hello.")]).ag.ask("hi")).answer).toBe("Hello.");
    const t = await newAgent([toolCall("get_overview", {}), say(""), say(""), say("")]).ag.ask("hi");
    expect(t.answer).toMatch(/didn't produce a readable answer/);
    expect(t.answer).toMatch(/Data used/);
  });

  it("stops after the configured number of steps", async () => {
    const chat = scripted(Array.from({ length: 5 }, () => toolCall("get_overview", {})));
    const ag = new Agent("fake", chat as never, env(), { agentMaxSteps: 3 });
    const t = await ag.ask("loop");
    expect(t.calls).toHaveLength(3);
    expect(t.answer).toMatch(/didn't produce a readable answer/);
  });
});

describe("tool schemas", () => {
  it("are valid JSON for the server, and all 42 tools exist (18 data tools, 20 analyst tools and 4 catalog tools)", () => {
    for (const sc of schemas()) {
      JSON.stringify(sc);
      expect(TOOLS).toHaveProperty(sc.function.name);
    }
    expect(Object.keys(TOOLS)).toHaveLength(42);
  });
});
