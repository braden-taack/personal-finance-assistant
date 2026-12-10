/**
 * FinanceService: the one API the screens use. Everything in and out is JSON-safe, so the same service runs in-process
 * (Android, over Expo SQLite) or behind the local server's RPC endpoint (web). Each method is shaped by what a screen
 * needs and delegates to the repository, importer, categorizer and report modules.
 */
import { DEFAULT_CONFIG, type CoreConfig } from "../config/defaults";
import { todayIso } from "../db/migrations";
import { monthOf, monthsOfYear } from "../dates";
import {
  addCategory, categoryTable, copyBudgetForward, copyPaychecksForward, deactivateCategory, deleteTransactions, effectiveAmount,
  effectiveBudget, effectivePaychecks, fetchBudgets, fetchPaychecks, fetchReviewQueue, fetchTransactions, getBank, getBanks,
  fetchLabeled, getCategories, getSetting, insertTransactions, paycheckTotals, renameCategory, replaceBudget, saveBank, savePaychecks,
  savingsCategories, setCategory, setCategorySavings, setSetting, transactionMonths, updateTransactions,
  type Bank, type CategoryRow, type ExpenseRow, type NewTransaction, type PaycheckInput, type PaycheckLine, type PaycheckPeriodName,
  type PaycheckTotals, type Transaction, type TransactionChanges,
} from "../repo";
import { schemaVersion } from "../db/migrations";
import * as importer from "../importer";
import { PLAN_STEP_LABELS, loadProfile, saveProfile, LIMITS_2026, ACCOUNT_KINDS, type Profile } from "../analyst";
import * as analyst from "../analyst/toolkit";
import * as catalogTools from "../analyst/catalogTools";
import { backupFilename, exportBackup, parseBackup, restoreBackup, serializeBackup, summarizeBackup, summarizeCurrent, type BackupSummary } from "../backup";
import { PlaidClient, PlaidError, loadItems, saveItems, syncItem, toLinkedAccounts, tokenSecretName, type PlaidEnv, type PlaidItem, type SyncSummary } from "../plaid";
import * as reports from "../reports";
import { PAYCHECK_PERIODS, SHARED_SPLIT } from "../config/defaults";
import { categorizeRows, llmModelSetting, llmParallelSetting } from "../categorize/pipeline";
import { Agent, applyAction, rejectAction, type Action, type ToolCallRecord } from "../assistant";
import { trainClassifier, type TrainMetrics } from "../categorize/classifier";
import { DecisionModelEngine, ENGINE_IDS, ENGINE_LABELS, buildEngine, evaluateEngines, loadCategorizerSettings, type CategorizerSettings, type EngineScore } from "../categorize/engines";
import type { FetchLike, LlmClient, ModelInfo } from "../llm/client";
import { isSecretName, SECRET_NAMES, type SecretStore } from "../secrets";
import type { Storage } from "../storage/types";
import { round2 } from "../text";

export interface ServiceDeps {
  cfg?: CoreConfig;
  llm?: LlmClient;
  /** Today as yyyy-mm-dd; injectable for tests. */
  today?: () => string;
  /** True where this service may talk to Plaid (the local server). It is false on the phone, which must never hold Plaid's secret. */
  plaid?: boolean;
  /** Where API keys and tokens are kept. Without one, secrets can't be saved. */
  secrets?: SecretStore;
  /** HTTP transport for the optional decision-model engine (defaults to the global fetch). */
  fetchFn?: FetchLike;
  /** Called before a bulk import so a file-based host can back the database up. Optional. */
  onBeforeImport?: () => Promise<void>;
}

export type DashboardInput = { mode: "month"; month: string } | { mode: "year"; year: number };

export interface PaycheckView {
  period: PaycheckPeriodName;
  lines: Array<{ category: string; subcategory: string; amount: number }>;
  totals: PaycheckTotals;
}

export interface TransactionFilter {
  category?: string; // a name, "All" (default) or "Uncategorized"
  bank?: string; // a name, "All" (default) or "(none)"
  text?: string;
  source?: string; // "All" (default) or a cat_source
  start?: string;
  end?: string;
  limit?: number;
  offset?: number;
}

export type TxRow = Transaction & { effective: number };

/** A row of the import preview: the normalized CSV row plus what the checks found. */
export interface PreviewRow extends importer.NormalizedRow {
  index: number;
  isTransfer: boolean;
  duplicate: null | { source: "db" | "file"; exact: boolean; score: number; daysApart: number; match: { ref: number; date: string; description: string; amount: number; bank: string | null } };
}

export interface ImportAnalysis {
  columns: string[];
  sample: Array<Record<string, string>>;
  rowCount: number;
  mapping: Record<importer.Field, string | null>;
  bank: string | null;
  bankWhy: string;
  /** The bank's saved mapping, when it fits this file's columns. */
  savedMapping: importer.Mapping | null;
  chargesNegative: boolean;
}

export interface ImportCommitRow {
  index: number;
  action: "import" | "skip";
  /** Overrides for rows the user edited in the preview. */
  date?: string | null;
  shared?: boolean;
}

export interface ImportResult {
  imported: number;
  skipped: number;
  sources: Record<string, number>;
  needsReview: number;
  llmModel: string | null;
  batch: string;
}

const PERIOD_ORDER = PAYCHECK_PERIODS;

/** One entry of the assistant conversation as the screen shows it. */
export interface AssistantMessage {
  role: "user" | "assistant";
  content: string;
  calls?: ToolCallRecord[];
  ungrounded?: string[];
  staged?: number[];
  events?: string[];
}

export interface AssistantState {
  /** Why the assistant can't answer right now (LLM unreachable), else null. */
  unavailable: string | null;
  model: string | null;
  log: AssistantMessage[];
  /** Actions the assistant proposed that the user hasn't approved or rejected yet. */
  pending: Action[];
}

export function createService(s: Storage, deps: ServiceDeps = {}) {
  const cfg = deps.cfg ?? DEFAULT_CONFIG;
  const today = deps.today ?? todayIso;
  let batchCounter = 0;

  /** The LM Studio address: the one saved in Settings, else the configured default. A phone needs this because "localhost" is the phone. */
  const llmUrl = async () => ((await getSetting(s, "llm_base_url")) ?? "").trim() || cfg.llmBaseUrl;
  const syncLlm = async () => {
    const url = await llmUrl();
    deps.llm?.setBaseUrl?.(url);
    return url;
  };
  const plaidOn = async () => (await getSetting(s, "plaid_enabled")) === "1";
  const requirePlaidOn = (on: boolean) => {
    if (!deps.plaid) throw new Error("Plaid is only available through the local server.");
    if (!on) throw new Error("Plaid is turned off. Turn it on in Settings first.");
  };
  const plaidMessage = (e: unknown) => (e instanceof PlaidError ? (e.code === "NETWORK" ? e.message : `Plaid: ${e.message} (${e.code})`) : e instanceof Error ? e.message : String(e));
  async function plaidCall<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) { throw new Error(plaidMessage(e)); }
  }
  /** Builds the client only when Plaid is on and both keys are saved. When it is off, nothing here runs or touches the network. */
  async function plaidClient(): Promise<PlaidClient> {
    requirePlaidOn(await plaidOn());
    if (!deps.secrets) throw new Error("Secure storage isn't available here.");
    const clientId = await deps.secrets.get("plaid_client_id");
    const secret = await deps.secrets.get("plaid_secret");
    if (!clientId || !secret) throw new Error("Save your Plaid client id and secret first (Settings > Bank connections).");
    return new PlaidClient({ clientId, secret, env: (await getSetting(s, "plaid_env")) === "production" ? "production" : "sandbox", fetchFn: deps.fetchFn });
  }

  // The assistant conversation lives here (one per app, like a Streamlit session), so approvals can change data.
  let agent: Agent | null = null;
  let log: AssistantMessage[] = [];
  let asking: Promise<unknown> = Promise.resolve();
  const toolEnv = () => ({ s, cfg, today });
  async function assistantState(): Promise<AssistantState> {
    let model: string | null = null;
    const url = await syncLlm();
    if (deps.llm) model = await deps.llm.resolveModel(await llmModelSetting(s, cfg));
    return {
      unavailable: model ? null : `The LLM server isn't reachable at ${url}. Start LM Studio's server${url.includes("localhost") || url.includes("127.0.0.1") ? " (on a phone, set its network address in Settings: localhost is the phone itself)" : ""}.`,
      model, log, pending: agent?.ctx.openActions() ?? [],
    };
  }

  async function monthOptions(): Promise<string[]> {
    const planned = (await s.all<{ month: string }>("SELECT month FROM budgets UNION SELECT month FROM paychecks")).map((r) => r.month);
    return [...new Set([...(await transactionMonths(s)), ...planned, monthOf(today())])].sort().reverse();
  }

  /** One paycheck's lines; for several months, amounts are summed line by line. */
  async function paycheckView(months: readonly string[], period: PaycheckPeriodName): Promise<PaycheckView> {
    const acc = new Map<string, { category: string; subcategory: string; amount: number; order: number }>();
    for (const m of months) {
      for (const l of (await effectivePaychecks(s, m)).filter((x) => x.period === period)) {
        const k = `${l.category}\u0000${l.subcategory}`;
        const cur = acc.get(k);
        if (cur) {
          cur.amount += l.amount;
          cur.order = Math.min(cur.order, l.sort_order);
        } else acc.set(k, { category: l.category, subcategory: l.subcategory, amount: l.amount, order: l.sort_order });
      }
    }
    const lines = [...acc.values()].sort((a, b) => a.order - b.order).map(({ category, subcategory, amount }) => ({ category, subcategory, amount: round2(amount) }));
    return { period, lines, totals: paycheckTotals(lines) };
  }

  const withEffective = (rows: Transaction[]): TxRow[] => rows.map((t) => ({ ...t, effective: effectiveAmount(t) }));

  return {
    // ---------------------------------------------------------------- shared data
    async meta() {
      return {
        schemaVersion: await schemaVersion(s),
        today: today(),
        thisMonth: monthOf(today()),
        months: await monthOptions(),
        categories: await getCategories(s),
        categoryRows: (await categoryTable(s)) as CategoryRow[],
        savingsCategories: await savingsCategories(s),
        banks: await getBanks(s),
        sharedSplit: SHARED_SPLIT,
      };
    },

    // ---------------------------------------------------------------- dashboard
    async dashboard(input: DashboardInput) {
      const t = today();
      const months = input.mode === "month" ? [input.month] : monthsOfYear(input.year, t);
      const year = input.mode === "month" ? +input.month.slice(0, 4) : input.year;
      const tx = await reports.expensesFor(s, months);
      const summary = await reports.summaryByCategory(s, months, tx);
      const periods = await Promise.all(PERIOD_ORDER.map((p) => paycheckView(months, p)));
      return {
        label: input.mode === "month" ? input.month : String(input.year),
        months,
        year,
        summary,
        table1: await reports.table1(s, months, summary),
        pay: await reports.paycheckSummary(s, months),
        paychecks: periods.filter((p) => p.period !== "commission" || p.lines.some((l) => l.amount !== 0)),
        transactionCount: tx.length,
        transactions: tx.map((t) => ({ id: t.id, date: t.date, bank: t.bank, description: t.description, category: t.category, amount: t.amount, effective: t.effective, shared: t.shared })),
      };
    },

    /** Monthly spend by category (my share) and take-home vs spending, over all data. */
    async trend() {
      const exp = (await reports.expensesFor(s, [...new Set((await fetchTransactions(s)).map((t) => monthOf(t.date)))]));
      const byKey = new Map<string, number>();
      const byMonth = new Map<string, number>();
      for (const t of exp) {
        const k = `${t.month}\u0000${t.category}`;
        byKey.set(k, (byKey.get(k) ?? 0) + t.effective);
        byMonth.set(t.month, (byMonth.get(t.month) ?? 0) + t.effective);
      }
      const months = [...byMonth.keys()].sort();
      return {
        byCategory: [...byKey].map(([k, effective]) => ({ month: k.split("\u0000")[0]!, category: k.split("\u0000")[1]!, effective: round2(effective) })).sort((a, b) => (a.month < b.month ? -1 : 1)),
        totals: await Promise.all(months.map(async (month) => ({ month, spent: round2(byMonth.get(month)!), takeHome: (await reports.paycheckSummary(s, [month])).take_home }))),
      };
    },

    sankey: (year: number) => reports.sankey(s, year, today()),

    // ---------------------------------------------------------------- transactions
    async transactions(f: TransactionFilter = {}): Promise<{ rows: TxRow[]; total: number; hasIncomeRows: boolean }> {
      let rows = await fetchTransactions(s, { start: f.start, end: f.end });
      if (f.category === "Uncategorized") rows = rows.filter((t) => !t.category);
      else if (f.category && f.category !== "All") rows = rows.filter((t) => t.category === f.category);
      if (f.bank === "(none)") rows = rows.filter((t) => !t.bank);
      else if (f.bank && f.bank !== "All") rows = rows.filter((t) => t.bank === f.bank);
      if (f.text) rows = rows.filter((t) => t.description.toLowerCase().includes(f.text!.toLowerCase()));
      if (f.source && f.source !== "All") rows = rows.filter((t) => t.cat_source === f.source);
      const offset = f.offset ?? 0;
      return { total: rows.length, hasIncomeRows: rows.some((t) => t.kind === "income"), rows: withEffective(f.limit ? rows.slice(offset, offset + f.limit) : rows.slice(offset)) };
    },
    async updateTransactions(ids: number[], changes: TransactionChanges) {
      return updateTransactions(s, ids, changes, today());
    },
    deleteTransactions: (ids: number[]) => deleteTransactions(s, ids),
    /** Manual entry. Negative amounts (refunds) are allowed. */
    async addTransaction(t: { date: string; description: string; amount: number; bank?: string | null; category?: string | null; shared?: boolean }) {
      if (!importer.parseFlexibleDate(t.date)) throw new Error("Enter a valid date.");
      if (!t.description.trim()) throw new Error("Enter a description.");
      if (!Number.isFinite(t.amount)) throw new Error("Enter an amount.");
      const row: NewTransaction = { date: importer.parseFlexibleDate(t.date)!, description: t.description.trim(), amount: t.amount, bank: t.bank ?? null, category: t.category ?? null, cat_source: t.category ? "manual" : null, cat_confidence: t.category ? 1 : null, shared: t.shared ? 1 : 0 };
      return insertTransactions(s, [row], `manual-${today()}`);
    },

    // ---------------------------------------------------------------- review queue
    async reviewQueue() {
      return withEffective(await fetchReviewQueue(s));
    },
    async setCategory(id: number, category: string) {
      await setCategory(s, id, category);
    },
    async retrain(): Promise<TrainMetrics> {
      return trainClassifier(s, cfg);
    },

    // ---------------------------------------------------------------- budgets
    async budget(month: string) {
      const saved = await fetchBudgets(s, month);
      const cats = await getCategories(s);
      let source = saved;
      let prefilledFrom: string | null = null;
      if (!saved.length) {
        const eff = await effectiveBudget(s, month);
        if (eff.length) {
          source = eff;
          prefilledFrom = eff[0]!.month;
        }
      }
      const amounts = new Map(source.map((b) => [b.category, b.amount]));
      return { month, saved: saved.length > 0, prefilledFrom, rows: cats.map((category) => ({ category, amount: amounts.get(category) ?? 0 })) };
    },
    async saveBudget(month: string, amounts: Record<string, number>) {
      for (const [c, a] of Object.entries(amounts)) if (!Number.isFinite(a) || a < 0) throw new Error(`Invalid amount for ${c}.`);
      // like the Python page, saving upserts the listed categories and leaves any others in place
      for (const [c, a] of Object.entries(amounts)) await s.run("INSERT INTO budgets(month, category, amount) VALUES(?,?,?) ON CONFLICT(month, category) DO UPDATE SET amount=excluded.amount", [month, c, a]);
    },
    replaceBudget: (month: string, amounts: Record<string, number>) => replaceBudget(s, month, amounts),
    copyBudget: (from: string, to: string) => copyBudgetForward(s, from, to),
    async budgetHistory() {
      const rows = await fetchBudgets(s);
      return { rows, categories: await getCategories(s) };
    },

    // ---------------------------------------------------------------- paychecks
    async paychecks(month: string) {
      const saved = await fetchPaychecks(s, month);
      const eff = saved.length ? saved : await effectivePaychecks(s, month);
      const byPeriod = (rows: PaycheckLine[]) => PERIOD_ORDER.map((period) => ({ period, lines: rows.filter((l) => l.period === period).map(({ category, subcategory, amount }) => ({ category, subcategory, amount })) }));
      return { month, saved: saved.length > 0, prefilledFrom: saved.length ? null : (eff[0]?.month ?? null), periods: byPeriod(eff).map((p) => ({ ...p, totals: paycheckTotals(p.lines) })) };
    },
    savePaychecks: (month: string, lines: PaycheckInput[]) => savePaychecks(s, month, lines),
    copyPaychecks: (from: string, to: string) => copyPaychecksForward(s, from, to),

    // ---------------------------------------------------------------- shared expenses
    async shared(month: string) {
      return {
        month,
        byCategory: await reports.roommateByCategory(s, month),
        itemized: await reports.itemized(s, month),
        stillOwedAll: await reports.stillOwed(s),
        message: await reports.requestMessage(s, month),
      };
    },
    async sharedYear(year: number) {
      return { byMonth: await reports.roommateByMonth(s, year, today()), breakdown: await reports.roommateYearBreakdown(s, year, today()) };
    },
    async setSettled(ids: number[], settled: boolean) {
      return updateTransactions(s, ids, { shared_settled: settled }, today());
    },

    // ---------------------------------------------------------------- import
    async importAnalyze(input: { filename: string; csvText: string }): Promise<ImportAnalysis> {
      const { columns, rows } = importer.readCsv(input.csvText);
      const mapping = importer.guessMapping(columns);
      const [bank, bankWhy] = await importer.guessBank(s, input.filename, columns, rows, mapping);
      const settings = bank ? await getBank(s, bank) : null;
      return {
        columns, sample: rows.slice(0, 5), rowCount: rows.length, mapping, bank, bankWhy,
        savedMapping: settings && importer.savedMappingFits(settings.mapping, columns) ? settings.mapping : null,
        chargesNegative: settings?.charges_negative ?? false,
      };
    },
    async importPreview(input: { csvText: string; bank: string; mapping: importer.Mapping; chargesNegative: boolean; remember: boolean }): Promise<PreviewRow[]> {
      if (input.remember) await saveBank(s, input.bank, input.mapping, input.chargesNegative);
      const { rows } = importer.readCsv(input.csvText);
      const clean = await importer.normalize(s, rows, input.mapping, input.bank, input.chargesNegative, today());
      const transfers = new Set(importer.flagTransfers(clean));
      const dupes = new Map((await importer.findDuplicates(s, clean, cfg)).map((d) => [d.new_idx, d]));
      return clean.map((r, index) => {
        const d = dupes.get(index);
        return { ...r, index, isTransfer: transfers.has(index), duplicate: d ? { source: d.match_source, exact: d.exact, score: d.score, daysApart: d.days_apart, match: d.match } : null };
      });
    },
    /** Categorize and insert. Rows come back from the preview with the user's decisions. */
    async importCommit(input: { rows: PreviewRow[]; decisions: ImportCommitRow[]; useLlm: boolean }): Promise<ImportResult> {
      const byIndex = new Map(input.decisions.map((d) => [d.index, d]));
      const keep: Array<PreviewRow & { date: string }> = [];
      for (const r of input.rows) {
        const d = byIndex.get(r.index);
        if (!d || d.action === "skip") continue;
        const date = d.date !== undefined ? d.date : r.date;
        if (!date || !importer.parseFlexibleDate(date)) throw new Error(`Row ${r.index + 1} (${r.description}) needs a date.`);
        keep.push({ ...r, date: importer.parseFlexibleDate(date)!, shared: d.shared === undefined ? r.shared : d.shared ? 1 : 0 });
      }
      await deps.onBeforeImport?.();
      const st = await loadCategorizerSettings(s, cfg);
      const ml = await buildEngine(s, st, deps.fetchFn, await deps.secrets?.get("decision_api_key"));
      await syncLlm();
      const { rows: done, llmModel } = await categorizeRows(s, keep, { useLlm: input.useLlm, cfg: { ...cfg, mlThreshold: st.threshold }, ml, llm: deps.llm });
      const batch = `${today()}-${(++batchCounter).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const toInsert: NewTransaction[] = done.map((o) => ({
        date: o.row.date, bank: o.row.bank, description: o.row.description, amount: o.row.amount, category: o.category, cat_source: o.cat_source,
        cat_confidence: o.cat_confidence, needs_review: o.needs_review, shared: o.row.shared,
        shared_settled: o.row.shared ? o.row.shared_settled : 0, shared_settled_date: o.row.shared ? o.row.shared_settled_date : null,
      }));
      const imported = await insertTransactions(s, toInsert, batch);
      for (const r of input.rows) {
        if (!r.duplicate) continue;
        const d = byIndex.get(r.index);
        await s.run("INSERT INTO dedupe_decisions(new_desc,new_date,new_amount,new_bank,existing_id,decision) VALUES(?,?,?,?,?,?)", [
          r.description, r.date, r.amount, r.bank, r.duplicate.source === "db" ? r.duplicate.match.ref : null, d ? (d.action === "skip" ? "skip" : "import") : null,
        ]);
      }
      const sources: Record<string, number> = {};
      for (const o of done) sources[o.cat_source ?? "none"] = (sources[o.cat_source ?? "none"] ?? 0) + 1;
      return { imported, skipped: input.rows.length - keep.length, sources, needsReview: done.filter((o) => o.needs_review).length, llmModel, batch };
    },

    // ---------------------------------------------------------------- assistant
    assistantState,
    /** Ask a question. Questions are handled one at a time so the conversation stays in order. */
    async assistantAsk(question: string): Promise<AssistantState> {
      const run = async () => {
        const state = await assistantState();
        if (!state.model || !deps.llm) throw new Error(state.unavailable ?? "The LLM server isn't reachable.");
        const llmClient = deps.llm;
        if (!agent) agent = new Agent(state.model, (messages, o) => llmClient.chat(messages, { tools: o.tools, model: o.model }), toolEnv(), cfg);
        agent.model = state.model;
        log.push({ role: "user", content: question });
        const turn = await agent.ask(question);
        log.push({ role: "assistant", content: turn.answer, calls: turn.calls, ungrounded: turn.ungrounded, staged: turn.staged, events: turn.events });
        return assistantState();
      };
      const next = asking.then(run, run);
      asking = next.catch(() => undefined);
      return next;
    },
    /** Apply a proposed action the user approved. */
    async assistantApprove(id: number): Promise<AssistantState> {
      const a = agent?.ctx.openActions().find((x) => x.id === id);
      if (!agent || !a) throw new Error("That action is no longer pending.");
      const [ok, msg] = await applyAction(a, toolEnv());
      agent.note(`Action ${a.id} (${a.summary}) was approved and ${ok ? `applied. ${msg}` : `FAILED: ${msg}`}`);
      log.push({ role: "assistant", content: `${ok ? "✅ " : "❌ "}${a.summary}: ${msg}` });
      return assistantState();
    },
    async assistantReject(id: number): Promise<AssistantState> {
      const a = agent?.ctx.openActions().find((x) => x.id === id);
      if (!agent || !a) throw new Error("That action is no longer pending.");
      rejectAction(a);
      agent.note(`Action ${a.id} (${a.summary}) was rejected by the user; nothing changed.`);
      log.push({ role: "assistant", content: `Rejected: ${a.summary}` });
      return assistantState();
    },
    async assistantReset(): Promise<AssistantState> {
      agent = null;
      log = [];
      return assistantState();
    },

    // ---------------------------------------------------------------- planning
    async planningProfile(): Promise<{ profile: Profile; categories: string[]; steps: Array<{ id: string; label: string }>; accountKinds: readonly string[]; limitsYear: number; limitsAsOf: string }> {
      return { profile: await loadProfile(s), categories: await getCategories(s), steps: Object.entries(PLAN_STEP_LABELS).map(([id, label]) => ({ id, label })), accountKinds: ACCOUNT_KINDS, limitsYear: LIMITS_2026.year, limitsAsOf: LIMITS_2026.asOf };
    },
    savePlanningProfile: (raw: unknown) => saveProfile(s, raw),
    /** The headline analyses for the Planning page, each with its assumptions and missing inputs. */
    async planningOverview() {
      const e = { s, today };
      const [waterfall, emergency, runway, savingsRate, matchGap, room, paycheck, netWorth, subs, forecast, catalog, rates, idle, cards] = await Promise.all([
        analyst.planningWaterfall(e), analyst.emergencyFundTarget(e), analyst.runway(e), analyst.savingsRate(e), analyst.matchGap(e),
        analyst.contributionRoom(e), analyst.paycheckAnalyzer(e), analyst.netWorth(e), analyst.subscriptionAudit(e), analyst.cashFlowForecast(e),
        catalogTools.catalogOverview(e), catalogTools.rateCompare(e), catalogTools.idleCashCost(e), catalogTools.cardRewardsOptimizer(e),
      ]);
      const missing = new Map<string, string>();
      for (const r of [waterfall, emergency, runway, matchGap, room, netWorth, forecast, rates, idle]) for (const m of r.missing_inputs) missing.set(m.field, m.why);
      return { waterfall, emergency, runway, savingsRate, matchGap, room, paycheck, netWorth, subscriptions: subs, forecast, catalog, rates, idle, cards, missing: [...missing].map(([field, why]) => ({ field, why })) };
    },

    // ---------------------------------------------------------------- Plaid (optional, off by default)
    async plaidStatus() {
      const secretNames = new Set(deps.secrets ? await deps.secrets.names() : []);
      return {
        available: !!deps.plaid,
        enabled: (await getSetting(s, "plaid_enabled")) === "1",
        env: ((await getSetting(s, "plaid_env")) === "production" ? "production" : "sandbox") as PlaidEnv,
        keysSet: { clientId: secretNames.has("plaid_client_id"), secret: secretNames.has("plaid_secret") },
        items: (await loadItems(s)).map(({ cursor: _c, ...i }) => i),
      };
    },
    async plaidConfigure(input: { enabled?: boolean; env?: PlaidEnv }) {
      if (!deps.plaid) throw new Error("Plaid is only available through the local server, because its secret must never be kept on a phone.");
      if (input.env !== undefined) {
        if (input.env !== "sandbox" && input.env !== "production") throw new Error("Environment must be sandbox or production.");
        await setSetting(s, "plaid_env", input.env);
      }
      if (input.enabled !== undefined) await setSetting(s, "plaid_enabled", input.enabled ? "1" : "0");
    },
    /** A short-lived token that lets the browser open Plaid's bank-login window. */
    async plaidLinkToken(): Promise<{ linkToken: string }> {
      const client = await plaidClient();
      let uid = await getSetting(s, "plaid_user_id");
      if (!uid) await setSetting(s, "plaid_user_id", (uid = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join("")));
      return { linkToken: await plaidCall(() => client.linkTokenCreate(uid!)) };
    },
    /** After the bank login: trade the one-time public token for an access token, which goes straight into secure storage. */
    async plaidConnect(input: { publicToken: string; institution: string }) {
      const client = await plaidClient();
      const { access_token, item_id } = await plaidCall(() => client.exchangePublicToken(input.publicToken));
      await deps.secrets!.set(tokenSecretName(item_id), access_token);
      const accounts = await plaidCall(() => client.accountsGet(access_token));
      const institution = input.institution.trim() || "Bank";
      const items = (await loadItems(s)).filter((i) => i.itemId !== item_id);
      items.push({ itemId: item_id, institution, cursor: null, accounts: await toLinkedAccounts(s, institution, accounts), connectedAt: today(), lastSync: null });
      await saveItems(s, items);
    },
    async plaidSetAccountBank(itemId: string, accountId: string, bank: string | null) {
      requirePlaidOn(await plaidOn());
      if (bank !== null && !(await getBanks(s)).includes(bank)) throw new Error("Choose one of your banks.");
      const items = await loadItems(s);
      const acct = items.find((i) => i.itemId === itemId)?.accounts.find((a) => a.id === accountId);
      if (!acct) throw new Error("That account isn't connected.");
      acct.bank = bank;
      await saveItems(s, items);
    },
    /** Fetch new transactions for one connection (or all) and run them through the normal categorize-and-review pipeline. */
    async plaidSync(itemId?: string): Promise<SyncSummary[]> {
      const client = await plaidClient();
      const st = await loadCategorizerSettings(s, cfg);
      const ml = await buildEngine(s, st, deps.fetchFn, await deps.secrets?.get("decision_api_key"));
      await deps.onBeforeImport?.();
      const items = await loadItems(s);
      const out: SyncSummary[] = [];
      for (const it of items.filter((i) => !itemId || i.itemId === itemId)) {
        const r = await plaidCall(() => syncItem({ s, secrets: deps.secrets!, client, today, ml, llm: deps.llm, cfg: { ...cfg, mlThreshold: st.threshold } }, it));
        const latest = await loadItems(s); // keep any bank mapping the user changed while this ran
        await saveItems(s, latest.map((x) => (x.itemId === it.itemId ? { ...r.item, accounts: r.item.accounts.map((a) => ({ ...a, bank: x.accounts.find((y) => y.id === a.id)?.bank ?? a.bank })) } : x)));
        out.push(r.summary);
      }
      return out;
    },
    /** Remove the connection at Plaid (which ends its billing), then forget its token. Imported transactions stay. */
    async plaidDisconnect(itemId: string) {
      const client = await plaidClient();
      const token = await deps.secrets!.get(tokenSecretName(itemId));
      if (token) {
        try { await client.itemRemove(token); } catch (e) { if (!(e instanceof PlaidError && e.code === "ITEM_NOT_FOUND")) throw new Error(plaidMessage(e)); }
        await deps.secrets!.delete(tokenSecretName(itemId));
      }
      await saveItems(s, (await loadItems(s)).filter((i: PlaidItem) => i.itemId !== itemId));
    },

    // ---------------------------------------------------------------- backup file
    /** Everything worth keeping, as one JSON file. Contains no keys, tokens, lock or trained model. */
    async exportBackup(): Promise<{ filename: string; text: string; summary: BackupSummary }> {
      const file = await exportBackup(s);
      return { filename: backupFilename(file.exportedAt), text: serializeBackup(file), summary: summarizeBackup(file) };
    },
    /** What is in a backup file next to what is in the app now, so the owner can see what a restore would replace. */
    async previewBackup(text: string): Promise<{ backup: BackupSummary; current: BackupSummary }> {
      return { backup: summarizeBackup(parseBackup(text)), current: await summarizeCurrent(s) };
    },
    /** Replace ALL data with the backup's, all or nothing. */
    async restoreBackup(text: string): Promise<BackupSummary> {
      const file = parseBackup(text); // validated before anything is touched
      await deps.onBeforeImport?.(); // the server keeps a copy of the database first
      const out = await restoreBackup(s, file);
      agent = null; // the assistant's conversation and pending actions referred to the old data
      log = [];
      return out;
    },

    // ---------------------------------------------------------------- settings
    async settings() {
      const url = await syncLlm();
      const models: ModelInfo[] = deps.llm ? await deps.llm.listModels() : [];
      return {
        llmReachable: models.length > 0,
        llmUrl: url,
        models,
        llmModel: await llmModelSetting(s, cfg),
        llmParallel: await llmParallelSetting(s, cfg),
        banks: await Promise.all((await getBanks(s)).map(async (n) => (await getBank(s, n))!)) as Bank[],
        categoryRows: (await categoryTable(s)) as CategoryRow[],
        hasModel: !!(await getSetting(s, "ml_classifier")),
      };
    },
    async categorizerSettings(): Promise<CategorizerSettings & { engines: Array<{ id: string; label: string }> }> {
      return { ...(await loadCategorizerSettings(s, cfg)), engines: ENGINE_IDS.map((id) => ({ id, label: ENGINE_LABELS[id] })) };
    },
    async saveCategorizerSettings(input: Partial<CategorizerSettings>) {
      if (input.engine !== undefined) {
        if (!(ENGINE_IDS as readonly string[]).includes(input.engine)) throw new Error("Unknown engine.");
        await setSetting(s, "categorizer_engine", input.engine);
      }
      if (input.threshold !== undefined) {
        if (!(input.threshold > 0 && input.threshold <= 1)) throw new Error("The threshold must be between 0 and 1.");
        await setSetting(s, "ml_threshold", input.threshold);
      }
      if (input.decisionUrl !== undefined) {
        const u = input.decisionUrl.trim();
        if (u && !/^https?:\/\//i.test(u)) throw new Error("The decision model URL must start with http:// or https://.");
        await setSetting(s, "decision_url", u);
      }
      if (input.decisionEnabled !== undefined) await setSetting(s, "decision_enabled", input.decisionEnabled ? "1" : "0");
    },
    /**
     * Score each engine on the owner's own labeled history (hold out every fifth row). The decision model is only
     * included when `includeDecision` is true and it is enabled; that sends up to `sample` held-out descriptions to it.
     */
    async evaluateCategorizers(input: { includeDecision?: boolean; sample?: number } = {}): Promise<{ labeledRows: number; threshold: number; scores: EngineScore[] }> {
      const st = await loadCategorizerSettings(s, cfg);
      const active = new Set(await getCategories(s));
      const labeled = (await fetchLabeled(s)).filter((r) => active.has(r.category));
      if (labeled.length < cfg.minTrainRows) throw new Error(`Need at least ${cfg.minTrainRows} labeled rows to test (have ${labeled.length}).`);
      const decision = input.includeDecision && st.decisionEnabled && st.decisionUrl ? new DecisionModelEngine({ url: st.decisionUrl, labels: await getCategories(s), fetchFn: deps.fetchFn, apiKey: await deps.secrets?.get("decision_api_key") }) : undefined;
      return { labeledRows: labeled.length, threshold: st.threshold, scores: await evaluateEngines(labeled, { threshold: st.threshold, decision, sample: input.sample ?? 200 }) };
    },
    /** Which secrets are set. Values are never returned. */
    async secretStatus(): Promise<{ available: boolean; set: Record<string, boolean> }> {
      const have = new Set(deps.secrets ? await deps.secrets.names() : []);
      return { available: !!deps.secrets, set: Object.fromEntries(SECRET_NAMES.map((n) => [n, have.has(n)])) };
    },
    async saveSecret(name: string, value: string): Promise<void> {
      if (!deps.secrets) throw new Error("Secure storage isn't available here.");
      if (!isSecretName(name)) throw new Error("Unknown secret.");
      if (!value.trim()) throw new Error("Enter a value, or use Clear.");
      await deps.secrets.set(name, value.trim());
    },
    async clearSecret(name: string): Promise<void> {
      if (!deps.secrets) throw new Error("Secure storage isn't available here.");
      if (!isSecretName(name)) throw new Error("Unknown secret.");
      await deps.secrets.delete(name);
    },
    async saveLlmSettings(input: { llmModel?: string; llmParallel?: number; llmUrl?: string }) {
      if (input.llmUrl !== undefined) {
        const u = input.llmUrl.trim().replace(/\/+$/, "");
        if (u && !/^https?:\/\/[^\s/]+/i.test(u)) throw new Error("The address must start with http:// or https://, for example http://192.168.1.20:1234/v1.");
        await setSetting(s, "llm_base_url", u);
      }
      if (input.llmModel !== undefined) await setSetting(s, "llm_model", input.llmModel);
      if (input.llmParallel !== undefined) await setSetting(s, "llm_parallel", Math.max(1, Math.trunc(input.llmParallel)));
    },
    async saveBank(name: string, mapping: Record<string, string | null | undefined>, chargesNegative: boolean) {
      await saveBank(s, name, mapping, chargesNegative);
    },
    async addCategory(name: string, isSavings = false) {
      if (!name.trim()) throw new Error("Enter a name.");
      await addCategory(s, name, "expense", isSavings);
    },
    setCategorySavings: async (name: string, isSavings: boolean) => void (await setCategorySavings(s, name, isSavings)),
    deactivateCategory: async (name: string) => void (await deactivateCategory(s, name)),
    renameCategory: (from: string, to: string) => renameCategory(s, from, to),
  };
}

export type FinanceService = ReturnType<typeof createService>;
export type ServiceMethod = keyof FinanceService;
export type { ExpenseRow };
