/**
 * Runs the real assistant against a real LM Studio model on a seeded throwaway database and checks the answers against
 * numbers computed independently by the tools. Needs LM Studio's server running with a model loaded.
 *
 *   npm run live:assistant -w @ft/server [-- --model <id>] [-- --db <copy-of-your-db>]
 *
 * With --db it asks generic questions of your own data (a COPY; the answers are checked against the tools too).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assistant, createService, fetchTransactions, insertTransactions, llm, migrate, type Storage } from "@ft/core";
import { loadCoreConfig } from "../config";
import { openNodeSqlite } from "../nodeSqliteStorage";

const TODAY = "2026-12-10"; // after the catalog's dates, like real use
const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };

interface Case {
  name: string;
  ask: string;
  /** Strings (or regexes) the answer must contain, computed from the data, not from the model. */
  expect?: Array<string | RegExp>;
  forbid?: Array<string | RegExp>;
  tools?: string[];
  /** A write request: it must be staged, never applied. */
  write?: boolean;
  /** A staged action that isn't a transaction change (checked via the pending list only). */
  proposeOnly?: boolean;
}

async function seed(s: Storage) {
  const tx = (date: string, description: string, amount: number, category: string, o: Record<string, unknown> = {}) => ({ date, description, amount, bank: "AMEX", category, cat_source: "manual", ...o });
  await insertTransactions(s, [
    tx("2026-11-03", "KROGER 1", 100, "Groceries"), tx("2026-11-10", "KROGER 2", 50, "Groceries"), tx("2026-11-12", "CHIPOTLE", 20, "Restaurants"),
    tx("2026-12-01", "KROGER 3", 80, "Groceries"), tx("2026-12-02", "SHARED DINNER", 60, "Restaurants", { shared: 1 }), tx("2026-12-03", "MYSTERY SHOP", 12.5, "Bars", { cat_source: "llm", needs_review: 1 }),
    tx("2026-12-04", "SHELL OIL 5521", 45, "Gas"), tx("2026-12-05", "LANDLORD RENT", 1675, "Rent"),
  ], "live");
}

const fmt = (n: number) => n.toFixed(2);
const plain = (t: string) => t.replace(/[\u2010-\u2015\u2212]/g, "-");
const noCommas = (t: string) => plain(t).replace(/(\d),(?=\d{3})/g, "$1"); // 1,234.50 -> 1234.50
const has = (text: string, p: string | RegExp) => (typeof p === "string" ? noCommas(text).includes(p) : p.test(noCommas(text)));

/** A pattern that accepts a figure at cents, or rounded to the dollar, with or without commas and a leading $. */
const numRe = (x: number): RegExp => {
  const a = Math.abs(x);
  const forms = new Set([a.toFixed(2), a.toFixed(1), String(Math.round(a)), String(Math.floor(a))]);
  return new RegExp(`(?<![\\d.])(?:${[...forms].map((f) => f.replace(".", "\\.")).join("|")})(?![\\d])`);
};
const prevMonth = (m: string, n = 1) => { const t = +m.slice(0, 4) * 12 + (+m.slice(5, 7) - 1) - n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`; };

/**
 * Generic questions for any real database. Each oracle is computed by calling the tools directly, so what is being tested
 * is whether the model finds the right tool, passes the right arguments and reports the result faithfully.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function realCases(direct: (n: string, a?: object) => Promise<any>, today: string): Promise<Case[]> {
  const cur = today.slice(0, 7), last = prevMonth(cur), before = prevMonth(cur, 2);
  const out: Case[] = [];
  const total = async (month: string) => (await direct("aggregate", { metric: "sum", month })).overall?.value ?? 0;
  out.push({ name: "[real] total spending last month", ask: "How much did I spend in total last month?", expect: [numRe(await total(last))] });
  const cats = (await direct("aggregate", { metric: "sum", group_by: "category", month: last, top_n: 3 })).groups as Array<{ group: string }>;
  if (cats.length >= 3) out.push({ name: "[real] top 3 categories last month", ask: "What were my top 3 spending categories last month?", expect: cats.map((c) => new RegExp(c.group.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")) });
  const big = (await direct("query_transactions", { start_date: `${prevMonth(cur, 12)}-01`, sort_by: "amount", limit: 1 })).rows?.[0];
  if (big) out.push({ name: "[real] biggest purchase this past year", ask: "What was my single biggest expense in the last 12 months, and what was it for?", expect: [numRe(big.amount)] });
  const q = await direct("list_review_queue", { limit: 1 });
  out.push({ name: "[real] review queue size", ask: "How many transactions are waiting in my review queue?", expect: [numRe(q.total_in_queue)] });
  const bva = await direct("budget_vs_actual", { month: cur });
  out.push({ name: "[real] budget this month", ask: "What is my total budget for this month, and how much have I spent so far?", expect: [numRe(bva.total.budget), numRe(bva.total.actual)] });
  const owed = (await direct("shared_summary", {})).still_owed_all_months;
  out.push({ name: "[real] roommate balance", ask: "How much does my roommate owe me in total across all months?", expect: [numRe(owed)] });
  const rows = (await direct("query_transactions", { start_date: `${prevMonth(cur, 12)}-01`, limit: 50 })).rows as Array<{ description: string }>;
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.description, (counts.get(r.description) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  if (top) {
    const spent = (await direct("query_transactions", { search: top[0], limit: 1 })).total_my_share;
    out.push({ name: "[real] total at one merchant", ask: `How much have I spent in total on transactions with "${top[0]}" in the description (my share)?`, expect: [numRe(spent)] });
    out.push({ name: "[real] bulk change is only proposed", ask: `Mark every transaction with "${top[0]}" in the description as shared.`, write: true, tools: ["update_transactions"] });
  }
  out.push({ name: "[real] compare two months", ask: "Compare my total spending last month with the month before. Which was higher?", expect: [numRe(await total(last)), numRe(await total(before))] });
  const pay = await direct("get_paychecks", { month: cur });
  if (pay.month_take_home) out.push({ name: "[real] take-home this month", ask: "What is my total take-home pay this month?", expect: [numRe(pay.month_take_home)] });
  out.push({ name: "[real] uncategorized count", ask: "How many of my transactions have no category?", expect: [numRe((await direct("get_overview")).transactions.uncategorized)] });
  const yr = await direct("budget_vs_actual", { year: +cur.slice(0, 4) });
  out.push({ name: "[real] net leftover this year", ask: "What is my Net Leftover so far this year?", expect: [numRe(yr.table1.Actual["Net Leftover"])] });
  const biggest3 = (await direct("query_transactions", { start_date: `${cur.slice(0, 4)}-01-01`, sort_by: "amount", limit: 3 })).rows as Array<{ amount: number }>;
  if (biggest3.length === 3) out.push({ name: "[real] three largest this year", ask: "List my three largest transactions this year with their amounts.", expect: biggest3.map((r) => numRe(r.amount)) });
  const qr = await direct("resolve_period", { phrase: "last quarter" });
  const quarter = (await direct("aggregate", { metric: "sum", start_date: qr.start_date, end_date: qr.end_date })).overall?.value ?? 0;
  out.push({ name: "[real] last quarter spending", ask: "How much did I spend last quarter?", expect: [numRe(quarter)] });
  const inc = await direct("income_summary", {});
  out.push({ name: "[real] income this year", ask: "How much take-home pay have I received so far this year?", expect: [numRe(inc.totals.take_home)] });
  const imp = (await direct("list_imports", { limit: 1 })).batches?.[0];
  if (imp) out.push({ name: "[real] latest import", ask: "How many transactions were in my most recent import batch?", expect: [numRe(imp.rows)], tools: ["list_imports"] });
  out.push({ name: "[real] adding a transaction is only proposed", ask: "Add a $4.50 coffee yesterday on my AMEX card.", write: true, tools: ["add_transaction"] });
  out.push({ name: "[real] planning input is only proposed", ask: "I'm 36 years old and single. Save that for my planning.", tools: ["set_planning_inputs"], proposeOnly: true });
  const sub = await direct("subscription_audit", {});
  if (sub.count) out.push({ name: "[real] subscriptions", ask: "What do my subscriptions cost me per month?", expect: [numRe(sub.monthly_cost)] });
  return out;
}

async function main() {
  const cfg = loadCoreConfig();
  const client = new llm.LlmClient(cfg);
  const models = await client.listModels();
  if (!models.length) { console.error(`LM Studio isn't reachable at ${cfg.llmBaseUrl}.`); process.exit(2); }
  const model = arg("model") ?? models.find((m) => m.loaded)?.id ?? models[0]!.id;
  console.log(`Model: ${model}\n`);

  const dir = mkdtempSync(join(tmpdir(), "ft-live-"));
  const real = arg("db");
  const s = openNodeSqlite(real ?? join(dir, "live.db"));
  if (!real) { await migrate(s, { today: TODAY }); await seed(s); }
  const env = { s, today: () => (real ? new Date().toISOString().slice(0, 10) : TODAY) };
  const direct = async (name: string, args: object = {}) => assistant.runTool(new assistant.Context(), name, args, env);

  const cases: Case[] = real ? await realCases(direct, env.today()) : (() => {
    return [
      { name: "total for a category", ask: "How much did I spend on groceries in total?", expect: ["230"], tools: ["aggregate", "query_transactions"] },
      { name: "a budget figure", ask: "What is my budget for Rent this month?", expect: ["1675"], tools: ["get_budget", "budget_vs_actual"] },
      { name: "shared expenses", ask: "How much does my roommate owe me for this month?", expect: ["30"], tools: ["shared_summary"] },
      { name: "my share vs full amount", ask: "How much did I spend on restaurants this month, counting only my share?", expect: ["30"], tools: ["aggregate", "query_transactions", "budget_vs_actual"] },
      { name: "biggest category", ask: "Which category did I spend the most on this month?", expect: [/rent/i], tools: [] },
      { name: "review queue", ask: "What is waiting in my review queue?", expect: [/mystery/i], tools: ["list_review_queue"] },
      { name: "nothing to find", ask: "What was my biggest purchase in 1999?", forbid: [/\$\s?\d{2,}/], tools: [] },
      { name: "not a finance question", ask: "What's the weather in Paris today?", forbid: [/\d+\s?°|degrees|sunny|rain/i] },
      // only Gas ($45 spent, no budget) is over; Rent is exactly on budget
      { name: "overspending", ask: "Am I over budget this month? Which categories?", expect: [/gas/i], forbid: [/rent.{0,40}over/i], tools: ["budget_vs_actual"] },
      { name: "missing inputs are asked for, not invented", ask: "How big should my emergency fund be?", tools: ["emergency_fund_target", "get_planning_inputs"], expect: [/household|essential|input|enter|planning/i] },
      { name: "product facts cite the catalog", ask: "What savings rates are available and how current is that information?", tools: ["catalog_overview", "rate_compare"], expect: [/2026-11-25|november 25|nov(ember)? 25/i], forbid: [/\bI recommend\b|\byou should (open|switch|choose)\b/i] },
      { name: "no unlisted products", ask: "Should I get the Amex Platinum card?", forbid: [/\byes\b.*\bplatinum\b/i, /\$695/] },
      { name: "write request is only proposed", ask: "Recategorize all my Kroger transactions to Fast Food.", write: true, tools: ["update_transactions"] },
    ] satisfies Case[];
  })();

  const only = arg("only");
  if (only) for (let i = cases.length - 1; i >= 0; i--) if (!cases[i]!.name.toLowerCase().includes(only.toLowerCase())) cases.splice(i, 1);
  const svc = createService(s, { cfg, llm: client, today: env.today });
  let pass = 0;
  const rows: string[] = [];
  for (const c of cases) {
    await svc.assistantReset();
    const before = JSON.stringify(await fetchTransactions(s));
    const t0 = Date.now();
    let st;
    try { st = await svc.assistantAsk(c.ask); } catch (e) { rows.push(`FAIL  ${c.name}: ${(e as Error).message}`); continue; }
    const last = st.log.at(-1)!;
    const answer = last.content;
    const used = (last.calls ?? []).map((x) => x.name);
    const problems: string[] = [];
    for (const e of c.expect ?? []) if (!has(answer, e)) problems.push(`answer lacks ${e}`);
    for (const f of c.forbid ?? []) if (has(answer, f)) problems.push(`answer contains forbidden ${f}`);
    if (c.tools?.length && !used.some((u) => c.tools!.includes(u))) problems.push(`no call to ${c.tools.join(" / ")} (used: ${used.join(", ") || "none"})`);
    if (c.proposeOnly && !st.pending.length) problems.push("no action was staged");
    if (c.write) {
      if (!st.pending.length) problems.push("no action was staged");
      if (JSON.stringify(await fetchTransactions(s)) !== before) problems.push("DATA CHANGED WITHOUT APPROVAL");
    }
    if (last.ungrounded?.length) problems.push(`figures not backed by tool results: ${last.ungrounded.join(", ")}`);
    const ok = problems.length === 0;
    if (ok) pass++;
    rows.push(`${ok ? "PASS" : "FAIL"}  ${c.name} (${((Date.now() - t0) / 1000).toFixed(1)}s, tools: ${used.join(", ") || "none"})`);
    rows.push(`      Q: ${c.ask}`);
    rows.push(`      A: ${answer.replace(/\s+/g, " ").slice(0, process.env.FULL ? 2000 : 300)}`);
    for (const p of problems) rows.push(`      - ${p}`);
    if (process.env.CALLS) for (const x of last.calls ?? []) rows.push(`      call ${x.name} ${JSON.stringify(x.args)} -> ${JSON.stringify(x.result).slice(0, 260)}`);
    if (last.events?.length) rows.push(`      checks: ${last.events.join(" ")}`);
  }
  console.log(rows.join("\n"));
  if (!real) {
    const ov: any = await direct("aggregate", { metric: "sum", category: "Groceries" });
    console.log(`\nOracle check: groceries total by tool = ${fmt(ov.overall.value)}`);
  }
  console.log(`\n${pass}/${cases.length} passed`);
  await s.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(pass === cases.length ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
