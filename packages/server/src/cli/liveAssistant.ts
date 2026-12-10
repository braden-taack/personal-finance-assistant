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
const has = (text: string, p: string | RegExp) => (typeof p === "string" ? plain(text).replace(/,/g, "").includes(p) : p.test(plain(text)));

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

  const cases: Case[] = real ? [] : (() => {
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
