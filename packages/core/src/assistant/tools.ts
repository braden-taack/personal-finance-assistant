/**
 * Tools the assistant can call. Port of agent_tools.py. No LLM in here, so everything is testable.
 *
 * Read tools compute every figure in code (the model never does arithmetic). Write tools never touch the database:
 * they validate the request against real data, then *stage* an action. Nothing changes until the user approves the
 * staged action (applyAction), so a wrong guess by the model can't alter the books.
 */
import { DEFAULT_CONFIG, SHARED_SPLIT, type CoreConfig } from "../config/defaults";
import { cleanDescription, roundNumpy2, roundPy, roundPy2, sumKahan, sumPairwise } from "../text";
import { monthOf, monthsOfYear } from "../dates";
import { trainClassifier } from "../categorize/classifier";
import { todayIso } from "../db/migrations";
import {
  EDITABLE_FIELDS, addCategory, categoryTable, copyBudgetForward, copyPaychecksForward, deactivateCategory, deleteTransactions,
  effectiveAmount, effectiveBudget, effectivePaychecks, fetchBudgets, fetchPaychecks, fetchReviewQueue, fetchTransactions, getBanks,
  getCategories, insertTransactions, paycheckTotals, renameCategory, savePaychecks, setBudget, setCategory, setCategorySavings, transactionMonths,
  updateTransactions, type PaycheckLine, type Transaction, type TransactionChanges,
} from "../repo";
import * as reports from "../reports";
import type { Storage } from "../storage/types";
import { argMax, argMin, groupMean, mean, median, monthRange, slope } from "./stats";

export const AGENT_MAX_ROWS = 50;
const MAX_BULK_ROWS = 500;
const UNCATEGORIZED = "Uncategorized";
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** A request the tool can't honour; the message goes back to the model so it can correct itself. */
export class ToolError extends Error {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Args = Record<string, any>;

export interface ToolEnv {
  s: Storage;
  cfg?: CoreConfig;
  today?: () => string;
}
const todayOf = (env: ToolEnv) => (env.today ?? todayIso)();

export interface Action {
  id: number;
  tool: string;
  args: Args;
  summary: string;
  preview: Args[];
  rows_affected: number | null;
  status: "pending" | "applied" | "rejected" | "failed";
  result: string | null;
}

/** Stable JSON (sorted keys), so equal arguments compare equal whatever their key order. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** Per-conversation state shared by tools: the staged (pending) actions. */
export class Context {
  pending: Action[] = [];
  private next = 1;

  stage(tool: string, args: Args, summary: string, preview: Args[] = [], rowsAffected: number | null = null): Args {
    const dup = this.pending.find((a) => a.status === "pending" && a.tool === tool && canon(a.args) === canon(args));
    if (dup) return Context.ack(dup); // asking twice for the same thing must not queue it twice
    const action: Action = { id: this.next++, tool, args, summary, preview, rows_affected: rowsAffected, status: "pending", result: null };
    this.pending.push(action);
    return Context.ack(action);
  }

  static ack(a: Action): Args {
    return {
      status: "pending_user_approval", action_id: a.id, summary: a.summary, rows_affected: a.rows_affected, preview: a.preview.slice(0, 5),
      note: "NOTHING HAS CHANGED YET. The user must approve this action in the Pending actions panel.",
    };
  }

  openActions(): Action[] {
    return this.pending.filter((a) => a.status === "pending");
  }
}

// ---------------------------------------------------------------- registry
interface Tool {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Args; required: string[] };
  fn: (ctx: Context, args: Args, env: ToolEnv) => Promise<unknown>;
  write: boolean;
  /** Accepts the shared filter arguments (Python's **filters). */
  filters: boolean;
}
export const TOOLS: Record<string, Tool> = {};
export const todayFromEnv = (env: ToolEnv): string => (env.today ?? todayIso)();

export function registerTool(name: string, description: string, props: Args, opts: { required?: string[]; write?: boolean; filters?: boolean }, fn: Tool["fn"]) {
  TOOLS[name] = { name, description, parameters: { type: "object", properties: props, required: opts.required ?? [] }, fn, write: !!opts.write, filters: !!opts.filters };
}

/** The tool list in OpenAI function-calling format. */
export const schemas = () => Object.values(TOOLS).map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));

/** Make a value JSON-safe the way the Python `_py` did: floats rounded to 4 places, NaN/Infinity -> null. */
function py(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(py);
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, py(v)]));
  if (typeof x === "number") return Number.isFinite(x) ? roundPy(x, 4) : null;
  return x === undefined ? null : x;
}

export async function runTool(ctx: Context, name: string, args: unknown, env: ToolEnv): Promise<Args> {
  const t = TOOLS[name];
  if (!t) return { error: `Unknown tool '${name}'. Available tools: ${JSON.stringify(Object.keys(TOOLS).sort())}` };
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "Tool arguments must be a JSON object." };
  const a = args as Args;
  try {
    if (!t.filters) {
      const known = Object.keys(t.parameters.properties);
      const bad = Object.keys(a).find((k) => !known.includes(k));
      if (bad) throw new TypeError(`${name}() got an unexpected keyword argument '${bad}'`);
    }
    const missing = t.parameters.required.find((k) => !(k in a));
    if (missing) throw new TypeError(`${name}() missing required argument: '${missing}'`);
    return py(await t.fn(ctx, a, env)) as Args;
  } catch (e) {
    if (e instanceof ToolError) return { error: e.message };
    if (e instanceof TypeError) return { error: `Bad arguments for ${name}: ${e.message}. Expected parameters: ${JSON.stringify(Object.keys(t.parameters.properties).sort())}` };
    return { error: `${name} failed: ${e instanceof Error ? e.name : "Error"}: ${e instanceof Error ? e.message : e}` };
  }
}

const tool = registerTool;

// ---------------------------------------------------------------- argument helpers
const asBool = (v: unknown, name: string): boolean => {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && ["true", "false"].includes(v.trim().toLowerCase())) return v.trim().toLowerCase() === "true";
  throw new ToolError(`'${name}' must be true or false.`);
};
const asNum = (v: unknown, name: string): number => {
  const x = typeof v === "string" ? Number(v.replace(/[$,]/g, "")) : typeof v === "number" ? v : Number.NaN;
  if (typeof v === "string" && v.trim() === "") throw new ToolError(`'${name}' must be a number.`);
  if (Number.isNaN(x) || typeof v === "boolean" || v === null) throw new ToolError(`'${name}' must be a number.`);
  if (!Number.isFinite(x)) throw new ToolError(`'${name}' must be a finite number.`);
  return x;
};
const asInt = (v: unknown, fallback: number): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const asMonth = (v: unknown, name = "month"): string => {
  if (typeof v !== "string" || !MONTH_RE.test(v.trim())) throw new ToolError(`'${name}' must look like 2026-03 (yyyy-mm).`);
  return v.trim();
};
const asIso = (v: unknown, name: string): string => {
  const s = String(v).trim();
  const d = new Date(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new ToolError(`'${name}' must be a real date like 2026-03-15 (yyyy-mm-dd).`);
  return s;
};
/** Case-insensitive match of `value` against `options`, or a ToolError that lists the real options. */
function pick(value: unknown, options: readonly string[], what: string): string {
  const hit = options.find((o) => o.toLowerCase() === String(value).trim().toLowerCase());
  if (hit === undefined) throw new ToolError(`Unknown ${what} '${value}'. Valid ${what}s: ${pyList(options)}`);
  return hit;
}
/** Python's list repr, which the model reads in error messages. */
const pyList = (xs: readonly string[]) => `[${xs.map((x) => `'${x.replace(/'/g, "\\'")}'`).join(", ")}]`;
const allCategories = async (s: Storage) => getCategories(s, { kind: null, activeOnly: false });

// ---------------------------------------------------------------- filtering
const FILTERS: Args = {
  month: { type: "string", description: "Only this month, yyyy-mm." },
  start_date: { type: "string", description: "From this date (inclusive), yyyy-mm-dd." },
  end_date: { type: "string", description: "Up to this date (inclusive), yyyy-mm-dd." },
  category: { type: "string", description: "A category name, or 'Uncategorized'." },
  bank: { type: "string", description: "A bank name (e.g. AMEX), or '(none)'." },
  search: { type: "string", description: "Text contained in the description (case-insensitive)." },
  shared: { type: "boolean", description: "true = only shared-with-roommate rows, false = only unshared." },
  settled: { type: "boolean", description: "Settlement status of shared rows." },
  min_amount: { type: "number", description: "Full transaction amount is at least this." },
  max_amount: { type: "number", description: "Full transaction amount is at most this." },
  kind: { type: "string", enum: ["expense", "income", "all"], description: "Default is expense (what budgets count). Income rows are legacy imports." },
  source: { type: "string", enum: ["ml", "llm", "manual", "import", "rule"], description: "How the category was assigned." },
  needs_review: { type: "boolean", description: "Rows waiting in the review queue." },
  ids: { type: "array", items: { type: "integer" }, description: "Specific transaction ids." },
};

interface FRow extends Transaction {
  my_share: number;
  month: string;
  category_label: string;
}

async function frame(env: ToolEnv, f: Args, defaultKind: string | null = "expense"): Promise<FRow[]> {
  const unknown = Object.keys(f).filter((k) => !(k in FILTERS));
  if (unknown.length) throw new ToolError(`Unknown filter(s) ${pyList(unknown.sort())}. Valid filters: ${pyList(Object.keys(FILTERS).sort())}`);
  let df: FRow[] = (await fetchTransactions(env.s)).map((t) => ({ ...t, my_share: effectiveAmount(t), month: monthOf(t.date), category_label: t.category ? t.category : UNCATEGORIZED }));
  const kind = "kind" in f ? f.kind : defaultKind;
  if (kind !== null && kind !== "all") {
    const k = pick(kind, ["expense", "income"], "kind");
    df = df.filter((r) => r.kind === k);
  }
  if ("ids" in f) {
    const ids = new Set((f.ids as unknown[]).map((i) => Math.trunc(Number(i))));
    df = df.filter((r) => ids.has(r.id));
  }
  if ("month" in f) {
    const m = asMonth(f.month);
    df = df.filter((r) => r.month === m);
  }
  if ("start_date" in f) {
    const d = asIso(f.start_date, "start_date");
    df = df.filter((r) => r.date >= d);
  }
  if ("end_date" in f) {
    const d = asIso(f.end_date, "end_date");
    df = df.filter((r) => r.date <= d);
  }
  if ("category" in f) {
    if (String(f.category).trim().toLowerCase() === UNCATEGORIZED.toLowerCase()) df = df.filter((r) => r.category_label === UNCATEGORIZED);
    else {
      const c = pick(f.category, await allCategories(env.s), "category");
      df = df.filter((r) => r.category === c);
    }
  }
  if ("bank" in f) {
    if (String(f.bank).trim().toLowerCase() === "(none)") df = df.filter((r) => !r.bank);
    else {
      const b = pick(f.bank, await getBanks(env.s), "bank");
      df = df.filter((r) => r.bank === b);
    }
  }
  if ("search" in f) df = df.filter((r) => r.description.toLowerCase().includes(String(f.search).toLowerCase()));
  if ("shared" in f) {
    const v = asBool(f.shared, "shared");
    df = df.filter((r) => (r.shared === 1) === v);
  }
  if ("settled" in f) {
    const v = asBool(f.settled, "settled");
    df = df.filter((r) => (r.shared_settled === 1) === v);
  }
  if ("min_amount" in f) {
    const v = asNum(f.min_amount, "min_amount");
    df = df.filter((r) => r.amount >= v);
  }
  if ("max_amount" in f) {
    const v = asNum(f.max_amount, "max_amount");
    df = df.filter((r) => r.amount <= v);
  }
  if ("source" in f) {
    const v = pick(f.source, ["ml", "llm", "manual", "import", "rule"], "source");
    df = df.filter((r) => r.cat_source === v);
  }
  if ("needs_review" in f) {
    const v = asBool(f.needs_review, "needs_review");
    df = df.filter((r) => (r.needs_review === 1) === v);
  }
  return df;
}

function rowOut(r: FRow): Args {
  return {
    id: r.id, date: r.date, bank: r.bank || null, description: r.description, category: r.category_label, amount: roundPy2(r.amount),
    my_share: roundPy2(r.my_share), kind: r.kind, shared: !!r.shared, settled: !!r.shared_settled, source: r.cat_source,
    confidence: r.cat_confidence == null ? null : roundPy2(r.cat_confidence), needs_review: !!r.needs_review,
  };
}

const asField = (f: unknown): "my_share" | "amount" => {
  if (f === "my_share") return "my_share";
  if (f === "amount" || f === "full_amount_before_split") return "amount"; // "amount" still works, it just isn't advertised
  throw new ToolError("'field' must be 'my_share' (what the dashboard counts) or 'full_amount_before_split'.");
};
// The full amount is deliberately given an unattractive name: small models pick a field called "amount" for any "how much" question.
const FIELD_PROP = { type: "string", enum: ["my_share", "full_amount_before_split"], description: `OMIT this argument for normal questions: it defaults to my_share, what the dashboard calls spending (shared rows count ${Math.round(SHARED_SPLIT * 100)}%). Use full_amount_before_split ONLY when the user explicitly asks for the full or gross amount before splitting with the roommate.` };
const split = (a: Args, own: string[]) => Object.fromEntries(Object.entries(a).filter(([k]) => !own.includes(k)));

// ---------------------------------------------------------------- read tools
tool("get_overview", "Orientation: today's date, how much data exists and its date range, the category and bank names, review-queue size and how amounts are defined. Call this first when unsure what data or names exist.", {}, {}, async (_ctx, _a, env) => {
  const { s } = env;
  const info = (await s.get<{ n: number; first: string | null; last: string | null }>("SELECT COUNT(*) AS n, MIN(date) AS first, MAX(date) AS last FROM transactions"))!;
  const uncategorized = (await s.get<{ n: number }>("SELECT COUNT(*) AS n FROM transactions WHERE category IS NULL OR category=''"))!.n;
  const cats = await categoryTable(s);
  const today = todayOf(env);
  const active = cats.filter((c) => c.active && c.kind === "expense");
  return {
    today, current_month: today.slice(0, 7),
    transactions: { count: info.n, first_date: info.first, last_date: info.last, uncategorized },
    months_with_expenses: [...(await transactionMonths(s))].sort(),
    categories: active.map((c) => ({ name: c.name, is_savings: !!c.is_savings })),
    active_category_count: active.length,
    retired_categories: cats.filter((c) => !c.active).map((c) => c.name),
    banks: await getBanks(s),
    review_queue_count: (await fetchReviewQueue(s)).length,
    definitions: {
      amount: "Full transaction amount; positive = money spent, negative = refund.",
      my_share: `amount after the roommate split: shared rows count ${Math.round(SHARED_SPLIT * 100)}%, others 100%. The dashboard's Actual figures use my_share.`,
      budget_difference: "Budget minus Actual; positive = under budget, negative = over budget.",
    },
  };
});

const SORTS = ["date", "amount", "my_share", "description", "category"];
tool("query_transactions", `List individual transactions matching filters, sorted. Returns the matching row count and totals for ALL matches plus up to ${AGENT_MAX_ROWS} rows. Use it to find ids and see details.`,
  { ...FILTERS, sort_by: { type: "string", enum: SORTS }, descending: { type: "boolean" }, limit: { type: "integer", description: `Rows to return (default 25, max ${AGENT_MAX_ROWS}).` } }, { filters: true }, async (_c, a, env) => {
    const sortBy = a.sort_by ?? "date";
    if (!SORTS.includes(sortBy)) throw new ToolError("sort_by must be one of date, amount, my_share, description, category.");
    const filters = split(a, ["sort_by", "descending", "limit"]);
    const df = await frame(env, filters);
    const limit = Math.max(1, Math.min(asInt(a.limit ?? 25, 25), AGENT_MAX_ROWS));
    const desc = asBool(a.descending ?? true, "descending");
    const key = (r: FRow) => (sortBy === "category" ? r.category_label : (r as unknown as Args)[sortBy]);
    const sorted = [...df].sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0) * (desc ? -1 : 1)); // stable: ties keep their order
    return {
      filters, matching_rows: df.length, returned_rows: Math.min(df.length, limit),
      // totals are summed over the sorted rows, as pandas does, because float addition depends on the order
      total_amount: roundPy2(sumPairwise(sorted.map((r) => r.amount))), total_my_share: roundPy2(sumPairwise(sorted.map((r) => r.my_share))),
      rows: sorted.slice(0, limit).map(rowOut),
    };
  });

const GROUPS: Record<string, ((r: FRow) => string) | null> = {
  none: null,
  category: (r) => r.category_label,
  bank: (r) => r.bank || "(none)",
  month: (r) => r.month,
  year: (r) => r.date.slice(0, 4),
  merchant: (r) => cleanDescription(r.description) || "(blank)",
  shared: (r) => (r.shared ? "shared" : "not shared"),
  source: (r) => r.cat_source ?? "(none)",
};
const METRICS = ["sum", "avg", "min", "max", "count", "median"];

function agg(metric: string, v: number[], grouped: boolean): number {
  switch (metric) {
    case "sum": return grouped ? sumKahan(v) : sumPairwise(v);
    case "avg": return grouped ? groupMean(v) : mean(v);
    case "min": return Math.min(...v);
    case "max": return Math.max(...v);
    case "count": return v.length;
    default: return median(v);
  }
}

tool("aggregate", "Do math over transactions: sum, avg, min, max, median or count, optionally grouped (by category, bank, month, year, merchant, shared, source), with the same filters as query_transactions. ALWAYS use this for totals, averages, highs and lows; never calculate yourself. avg is per transaction. For average per MONTH use the trend tool.",
  { ...FILTERS, metric: { type: "string", enum: METRICS }, field: FIELD_PROP, group_by: { type: "string", enum: Object.keys(GROUPS), description: "Default none = one overall figure." }, top_n: { type: "integer", description: "Max groups to return (default 25)." } },
  { required: ["metric"], filters: true }, async (_c, a, env) => {
    const metric = a.metric;
    if (!METRICS.includes(metric)) throw new ToolError(`metric must be one of ${pyList(METRICS)}.`);
    const groupBy = a.group_by ?? "none";
    if (!(groupBy in GROUPS)) throw new ToolError(`group_by must be one of ${pyList(Object.keys(GROUPS))}.`);
    const field = asField(a.field ?? "my_share");
    const filters = split(a, ["metric", "field", "group_by", "top_n"]);
    const df = await frame(env, filters);
    const out: Args = { metric, field, filters, matching_rows: df.length };
    if (!df.length) return { ...out, overall: null, groups: [], note: "No transactions match these filters." };
    const vals = df.map((r) => r[field]);
    out.overall = { value: roundPy2(agg(metric, vals, false)), count: df.length };
    if (metric === "min" || metric === "max") {
      const i = metric === "min" ? argMin(vals) : argMax(vals);
      out.overall.transaction = rowOut(df[i]!);
    }
    const keyFn = GROUPS[groupBy];
    if (keyFn) {
      const buckets = new Map<string, number[]>();
      for (const r of df) buckets.set(keyFn(r), [...(buckets.get(keyFn(r)) ?? []), r[field]]);
      let table = [...buckets].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([group, v]) => ({ group, value: roundNumpy2(agg(metric, v, true)), count: v.length }));
      if (groupBy !== "month" && groupBy !== "year") table = [...table].sort((x, y) => (metric === "min" ? x.value - y.value : y.value - x.value));
      const topN = Math.max(1, asInt(a.top_n ?? 25, 25));
      out.groups_total = table.length;
      out.groups = table.slice(0, topN);
    }
    return out;
  });

function seriesStats(months: string[], s: number[], partial: boolean): Args {
  const complete = partial && s.length > 1 ? s.slice(0, -1) : s;
  const out: Args = {
    total: roundPy2(sumPairwise(s)), months_counted: s.length, mean_per_month: roundPy2(mean(s)),
    highest_month: { month: months[argMax(s)], value: roundPy2(Math.max(...s)) },
    lowest_month: { month: months[argMin(s)], value: roundPy2(Math.min(...s)) },
    first_month_value: roundPy2(complete[0]!), last_month_value: roundPy2(complete.at(-1)!),
  };
  out.change_abs = roundPy2(out.last_month_value - out.first_month_value);
  out.change_pct = out.first_month_value ? roundPy(out.change_abs / out.first_month_value * 100, 1) : null;
  if (complete.length >= 3) {
    const sl = slope(complete);
    out.slope_per_month = roundPy2(sl);
    out.direction = Math.abs(sl) <= 0.02 * Math.abs(mean(complete)) ? "flat" : sl > 0 ? "up" : "down";
  } else {
    out.slope_per_month = null;
    out.direction = "not enough months (need 3+)";
  }
  out.direction_months_used = complete.length;
  return out;
}

tool("trend", "Month-by-month totals over time with stats: mean per month (months with no spending count as 0), highest and lowest month, first-to-last change, trend slope and direction (up/down/flat). Same filters as query_transactions. Use group_by=category for a per-category trend summary.",
  { ...FILTERS, field: FIELD_PROP, group_by: { type: "string", enum: ["none", "category"] } }, { filters: true }, async (_c, a, env) => {
    const groupBy = a.group_by ?? "none";
    if (!["none", "category"].includes(groupBy)) throw new ToolError("group_by must be 'none' or 'category'.");
    const field = asField(a.field ?? "my_share");
    const filters = split(a, ["field", "group_by"]);
    const df = await frame(env, filters);
    if (!df.length) return { filters, months: [], note: "No transactions match these filters." };
    const sortedMonths = df.map((r) => r.month).sort();
    const lo = "start_date" in filters ? asMonth(String(filters.start_date).slice(0, 7), "start_date") : sortedMonths[0]!;
    const hi = "end_date" in filters ? asMonth(String(filters.end_date).slice(0, 7), "end_date") : sortedMonths.at(-1)!;
    const index = monthRange(lo, hi);
    const partial = hi === todayOf(env).slice(0, 7);
    const series = (rows: FRow[]) => index.map((m) => sumKahan(rows.filter((r) => r.month === m).map((r) => r[field])));
    const total = series(df);
    const out: Args = {
      field, filters, first_month: index[0], last_month: index.at(-1), last_month_partial: partial,
      months: index.map((m, i) => ({ month: m, value: roundPy2(total[i]!), count: df.filter((r) => r.month === m).length })),
      stats: seriesStats(index, total, partial),
    };
    if (groupBy === "category") {
      const names = [...new Set(df.map((r) => r.category_label))].sort();
      const per: Args[] = names.map((c) => ({ category: c, ...seriesStats(index, series(df.filter((r) => r.category_label === c)), partial) }));
      per.sort((x, y) => Math.abs(y.total as number) - Math.abs(x.total as number));
      out.categories = per.slice(0, 15);
      out.categories_total = per.length;
    }
    if (partial) out.note = "The last month is still in progress, so direction and change exclude it.";
    return out;
  });

function monthsArg(month: unknown, year: unknown, env: ToolEnv): string[] {
  if (month && year) throw new ToolError("Give either month or year, not both.");
  if (year) return monthsOfYear(Math.trunc(Number(year)), todayOf(env));
  return [asMonth(month || todayOf(env).slice(0, 7))];
}

tool("budget_vs_actual", "The dashboard's Summary by Category for a month or a whole year: Budget, Actual, Difference per category, the total, and Table 1 (401k Saved, Liquid Saved, Net Leftover). Difference = Budget - Actual (positive = under budget). Defaults to the current month.",
  { month: { type: "string", description: "yyyy-mm. Omit to use the current month." }, year: { type: "integer", description: "A whole year, e.g. 2026. Pass this for 'this year', 'so far this year', 'year to date' or any yearly question; otherwise only the current month is returned." } }, {}, async (_c, a, env) => {
    const months = monthsArg(a.month, a.year, env);
    const summary = await reports.summaryByCategory(env.s, months);
    const total = summary.at(-1)!;
    const body = summary.filter((r) => r.category !== reports.TOTAL && (r.budget !== 0 || r.actual !== 0));
    const t1 = await reports.table1(env.s, months, summary);
    const over = body.filter((r) => r.difference < 0);
    const row = (r: reports.Table1Row) => ({ "401k Saved": r.k401Saved, "Liquid Saved": r.liquidSaved, "Net Leftover": r.netLeftover });
    return {
      months, categories_over_budget: over.length, total_overspent: roundPy2(-sumPairwise(over.map((r) => r.difference))),
      categories: body.map((r) => ({ category: r.category, budget: r.budget, actual: r.actual, difference: r.difference, over_budget: r.difference < 0 })),
      total: { budget: total.budget, actual: total.actual, difference: total.difference },
      table1: { Budgeted: row(t1.budgeted), Actual: row(t1.actual) },
    };
  });

tool("get_budget", "The budget in force for a month (a month with nothing saved uses the most recent earlier month).", { month: { type: "string", description: "yyyy-mm (default current month)" } }, {}, async (_c, a, env) => {
  const month = asMonth(a.month || todayOf(env).slice(0, 7));
  const saved = await fetchBudgets(env.s, month);
  const eff = saved.length ? saved : await effectiveBudget(env.s, month);
  if (!eff.length) return { month, categories: [], note: "No budget saved for this or any earlier month." };
  return { month, saved_for_this_month: saved.length > 0, inherited_from_month: eff[0]!.month, categories: eff.map((r) => ({ category: r.category, amount: r.amount })), total: roundPy2(sumPairwise(eff.map((r) => r.amount))) };
});

tool("get_paychecks", "The paychecks for a month (mid, end and the occasional commission check) (carried forward from the latest earlier month if none saved) with gross, taxes, deductions, 401k, employer match and take-home per paycheck and for the month.", { month: { type: "string", description: "yyyy-mm (default current month)" } }, {}, async (_c, a, env) => {
  const month = asMonth(a.month || todayOf(env).slice(0, 7));
  const saved = await fetchPaychecks(env.s, month);
  const lines: PaycheckLine[] = saved.length ? saved : await effectivePaychecks(env.s, month);
  if (!lines.length) return { month, paychecks: [], note: "No paychecks saved for this or any earlier month." };
  const periods: Args = {};
  for (const period of [...new Set(lines.map((l) => l.period))]) {
    const p = lines.filter((l) => l.period === period);
    periods[period] = { lines: p.map((l) => ({ category: l.category, subcategory: l.subcategory, amount: l.amount })), totals: paycheckTotals(p) };
  }
  return { month, saved_for_this_month: saved.length > 0, inherited_from_month: lines[0]!.month, paychecks: periods, month_take_home: roundPy2(Object.values(periods).reduce((acc, p) => acc + p.totals.take_home, 0)) };
});

tool("shared_summary", "Shared expenses with the roommate for a month: shared total, what the roommate owes, settled and still owed per category, plus still owed from earlier months and across all months.", { month: { type: "string", description: "yyyy-mm (default current month)" } }, {}, async (_c, a, env) => {
  const month = asMonth(a.month || todayOf(env).slice(0, 7));
  const t = await reports.roommateByCategory(env.s, month);
  const tot = t.at(-1)!;
  return {
    month, roommate_share: roundPy2(1 - SHARED_SPLIT),
    categories: t.slice(0, -1).map((r) => ({ category: r.category, shared_total: r.sharedTotal, roommate_owes: r.roommateOwes, settled: r.settled, still_owed: r.stillOwed })),
    month_total: { shared_total: tot.sharedTotal, roommate_owes: tot.roommateOwes, settled: tot.settled, still_owed: tot.stillOwed },
    still_owed_from_earlier_months: await reports.stillOwed(env.s, month), still_owed_all_months: await reports.stillOwed(env.s),
  };
});

tool("list_review_queue", "Transactions waiting in the review queue, each with the best guess already filled in (category, where it came from and its confidence). Newest first.", { limit: { type: "integer", description: `Rows to return (default 25, max ${AGENT_MAX_ROWS}).` } }, {}, async (_c, a, env) => {
  const q = await fetchReviewQueue(env.s);
  const limit = Math.max(1, Math.min(asInt(a.limit ?? 25, 25), AGENT_MAX_ROWS));
  return {
    total_in_queue: q.length, returned_rows: Math.min(q.length, limit),
    rows: q.slice(0, limit).map((r) => ({ id: r.id, date: r.date, bank: r.bank || null, description: r.description, amount: roundPy2(r.amount), suggested_category: r.category || null, suggestion_source: r.cat_source, suggestion_confidence: r.cat_confidence == null ? null : roundPy2(r.cat_confidence) })),
  };
});

// ---------------------------------------------------------------- write tools (staged, never applied here)
const CHANGE_PROPS = {
  date: { type: "string", description: "yyyy-mm-dd" }, bank: { type: ["string", "null"] }, description: { type: "string" }, amount: { type: "number" },
  kind: { type: "string", enum: ["expense", "income"] }, category: { type: ["string", "null"], description: "An active category name; null clears it." },
  shared: { type: "boolean" }, shared_settled: { type: "boolean" },
  shared_amount: { type: ["number", "null"], description: "The part of the amount that is split with the roommate; null means the whole amount. Only for shared rows." },
};
const WHERE_PROP = { type: "object", properties: Object.fromEntries(Object.entries(FILTERS).filter(([k]) => k !== "ids")), description: "Select rows by filters instead of ids (at least one filter required)." };

async function cleanChanges(s: Storage, changes: unknown): Promise<TransactionChanges> {
  if (!changes || typeof changes !== "object" || Array.isArray(changes) || !Object.keys(changes).length) throw new ToolError("'changes' must be an object with at least one field to change.");
  const c = changes as Args;
  const bad = Object.keys(c).filter((k) => !(EDITABLE_FIELDS as readonly string[]).includes(k));
  if (bad.length) throw new ToolError(`Can't change ${pyList(bad.sort())}. Editable fields: ${pyList(EDITABLE_FIELDS)}`);
  const out: TransactionChanges = {};
  for (const [k, v] of Object.entries(c)) {
    if (k === "date") out.date = asIso(v, "date");
    else if (k === "amount") out.amount = roundPy2(asNum(v, "amount"));
    else if (k === "description") {
      if (!String(v ?? "").trim()) throw new ToolError("description can't be empty.");
      out.description = String(v).trim();
    } else if (k === "kind") out.kind = pick(v, ["expense", "income"], "kind");
    else if (k === "category") out.category = v === null || v === "" || String(v).toLowerCase() === UNCATEGORIZED.toLowerCase() ? null : pick(v, await getCategories(s, { kind: null }), "category");
    else if (k === "bank") out.bank = v === null || v === "" ? null : pick(v, await getBanks(s), "bank");
    else if (k === "shared_amount") {
      if (v === null || v === "") out.shared_amount = null;
      else {
        const n = roundPy2(asNum(v, "shared_amount"));
        if (n < 0) throw new ToolError("shared_amount can't be negative.");
        out.shared_amount = n;
      }
    } else (out as Args)[k] = asBool(v, k);
  }
  return out;
}

async function targets(env: ToolEnv, ids: unknown, where: unknown): Promise<FRow[]> {
  const hasIds = Array.isArray(ids) ? ids.length > 0 : !!ids;
  const hasWhere = !!where && typeof where === "object" && Object.keys(where as object).length > 0;
  if (hasIds === hasWhere) throw new ToolError("Give exactly one of 'ids' or 'where'.");
  if (hasWhere && !Object.keys(where as object).some((k) => k !== "kind")) throw new ToolError("'where' needs at least one real filter (not just kind), so it can't match every row.");
  const df = await frame(env, hasIds ? { ids } : (where as Args), null);
  if (hasIds) {
    const have = new Set(df.map((r) => r.id));
    const missing = [...new Set((ids as unknown[]).map((i) => Math.trunc(Number(i))))].filter((i) => !have.has(i)).sort((x, y) => x - y);
    if (missing.length) throw new ToolError(`No transaction with id [${missing.slice(0, 10).join(", ")}]. Look the ids up with query_transactions.`);
  }
  if (!df.length) throw new ToolError("No transactions match, so there is nothing to change.");
  if (df.length > MAX_BULK_ROWS) throw new ToolError(`That would touch ${df.length} rows; the limit is ${MAX_BULK_ROWS} per action. Narrow the filters.`);
  return df;
}

/** How a value reads in a preview. Booleans follow Python ("True"/"False"); whole floats keep ".0". */
const label = (v: unknown): string => (v === null || v === undefined || (Array.isArray(v) && !v.length) ? "none" : Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "True" : "False") : typeof v === "number" && Number.isInteger(v) ? v.toFixed(1) : String(v));

tool("update_transactions", "Propose changing fields on transactions (pick rows by ids OR by where-filters). Covers re-categorizing, fixing dates/amounts/descriptions/banks, marking shared or settled. The change is only PROPOSED; the user approves it in the UI.",
  { changes: { type: "object", properties: CHANGE_PROPS }, ids: FILTERS.ids, where: WHERE_PROP }, { required: ["changes"], write: true }, async (ctx, a, env) => {
    const changes = await cleanChanges(env.s, a.changes);
    const df = await targets(env, a.ids, a.where);
    const preview = df.slice(0, 8).map((r) => {
      const row: Args = { id: r.id, description: r.description.slice(0, 40) };
      for (const [k, v] of Object.entries(changes)) {
        const old = (r as unknown as Args)[k];
        row[k] = `${label(k === "shared" || k === "shared_settled" ? !!old : old)} -> ${label(v)}`;
      }
      return row;
    });
    const desc = Object.entries(changes).map(([k, v]) => `${k} = ${label(v)}`).join(", ");
    return ctx.stage("update_transactions", { ids: df.map((r) => r.id), changes }, `Set ${desc} on ${df.length} transaction(s)`, preview, df.length);
  });

tool("delete_transactions", "Propose permanently deleting transactions (by ids OR where-filters; filters must not be empty). Only PROPOSED; the user approves it in the UI.", { ids: FILTERS.ids, where: WHERE_PROP }, { write: true }, async (ctx, a, env) => {
  const df = await targets(env, a.ids, a.where);
  const preview = df.slice(0, 8).map((r) => ({ id: r.id, date: r.date, description: r.description, amount: roundPy2(r.amount) }));
  return ctx.stage("delete_transactions", { ids: df.map((r) => r.id) }, `DELETE ${df.length} transaction(s)`, preview, df.length);
});

tool("confirm_review", "Propose confirming review-queue items. Each item is {id, category}; omit category to accept the pre-filled guess. Confirmed labels become training data. Only PROPOSED; the user approves it in the UI.",
  { items: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, category: { type: "string" } }, required: ["id"] } } }, { required: ["items"], write: true }, async (ctx, a, env) => {
    const items = a.items;
    if (!Array.isArray(items) || !items.length) throw new ToolError("'items' must be a non-empty list of {id, category}.");
    if (items.length > MAX_BULK_ROWS) throw new ToolError(`At most ${MAX_BULK_ROWS} items per action.`);
    const queue = new Map((await fetchReviewQueue(env.s)).map((r) => [r.id, r]));
    const cats = await getCategories(env.s);
    const resolved: Args[] = [];
    const preview: Args[] = [];
    for (const it of items) {
      const id = Math.trunc(Number(it.id));
      const q = queue.get(id);
      if (!q) throw new ToolError(`Transaction ${id} is not in the review queue. See list_review_queue.`);
      let cat = it.category || (q.category && cats.includes(q.category) ? q.category : null);
      if (!cat) throw new ToolError(`Transaction ${id} has no usable suggestion; give it a category.`);
      cat = pick(cat, cats, "category");
      resolved.push({ id, category: cat });
      preview.push({ id, description: q.description.slice(0, 40), category: cat });
    }
    return ctx.stage("confirm_review", { items: resolved }, `Confirm ${resolved.length} review-queue item(s)`, preview.slice(0, 8), resolved.length);
  });

tool("set_budget", "Propose setting budget amounts for a month: {category: amount}. Other categories keep their current amounts. Only PROPOSED; the user approves it in the UI.",
  { month: { type: "string", description: "yyyy-mm" }, amounts: { type: "object", additionalProperties: { type: "number" } } }, { required: ["month", "amounts"], write: true }, async (ctx, a, env) => {
    const month = asMonth(a.month);
    if (!a.amounts || typeof a.amounts !== "object" || Array.isArray(a.amounts) || !Object.keys(a.amounts).length) throw new ToolError("'amounts' must map category names to amounts.");
    const cats = await getCategories(env.s);
    const clean: Record<string, number> = {};
    for (const [c, v] of Object.entries(a.amounts)) {
      const amt = roundPy2(asNum(v, `amount for ${c}`));
      if (amt < 0) throw new ToolError(`Budget for ${c} can't be negative.`);
      clean[pick(c, cats, "category")] = amt;
    }
    const current = await fetchBudgets(env.s, month);
    const base = current.length ? current : await effectiveBudget(env.s, month);
    const old = new Map(base.map((b) => [b.category, b.amount]));
    const preview = Object.entries(clean).map(([c, amt]) => ({ category: c, budget: `${(old.get(c) ?? 0).toFixed(2)} -> ${amt.toFixed(2)}` }));
    return ctx.stage("set_budget", { month, amounts: clean }, `Set ${Object.keys(clean).length} budget amount(s) for ${month}`, preview, Object.keys(clean).length);
  });

tool("copy_budget_forward", "Propose copying one month's budget to another (existing rows in the target are left alone). Only PROPOSED.", { from_month: { type: "string" }, to_month: { type: "string" } }, { required: ["from_month", "to_month"], write: true }, async (ctx, a, env) => {
  const from = asMonth(a.from_month, "from_month");
  const to = asMonth(a.to_month, "to_month");
  if (!(await fetchBudgets(env.s, from)).length) throw new ToolError(`No budget is saved for ${from}.`);
  return ctx.stage("copy_budget_forward", { from_month: from, to_month: to }, `Copy the budget from ${from} to ${to}`);
});

tool("set_paycheck_line", "Propose changing one paycheck line amount (the line must already exist, see get_paychecks). Only PROPOSED.",
  { month: { type: "string" }, period: { type: "string", enum: ["mid", "end", "commission"] }, category: { type: "string" }, subcategory: { type: "string" }, amount: { type: "number" } },
  { required: ["month", "period", "category", "subcategory", "amount"], write: true }, async (ctx, a, env) => {
    const month = asMonth(a.month);
    const period = pick(a.period, ["mid", "end", "commission"], "period");
    const amount = roundPy2(asNum(a.amount, "amount"));
    if (amount < 0) throw new ToolError("amount can't be negative.");
    const p = (await effectivePaychecks(env.s, month)).filter((l) => l.period === period);
    const hit = p.find((l) => l.category.toLowerCase() === String(a.category).toLowerCase() && l.subcategory.toLowerCase() === String(a.subcategory).toLowerCase());
    if (!hit) throw new ToolError(`No ${period} paycheck line ${a.category}/${a.subcategory} for ${month}. Existing lines: ${pyList(p.map((l) => `${l.category}/${l.subcategory}`))}`);
    const next = p.map((l) => (l.category === hit.category && l.subcategory === hit.subcategory ? { ...l, amount } : l));
    const before = paycheckTotals(p).take_home;
    const after = paycheckTotals(next).take_home;
    return ctx.stage("set_paycheck_line", { month, period, category: hit.category, subcategory: hit.subcategory, amount },
      `Set ${period} paycheck ${hit.category}/${hit.subcategory} for ${month} to ${amount.toFixed(2)}`,
      [{ line: `${hit.category}/${hit.subcategory}`, amount: `${hit.amount.toFixed(2)} -> ${amount.toFixed(2)}`, take_home_of_this_paycheck: `${before.toFixed(2)} -> ${after.toFixed(2)}` }]);
  });

tool("copy_paychecks_forward", "Propose copying one month's paychecks to another (existing lines in the target are left alone). Only PROPOSED.", { from_month: { type: "string" }, to_month: { type: "string" } }, { required: ["from_month", "to_month"], write: true }, async (ctx, a, env) => {
  const from = asMonth(a.from_month, "from_month");
  const to = asMonth(a.to_month, "to_month");
  if (!(await fetchPaychecks(env.s, from)).length) throw new ToolError(`No paychecks are saved for ${from}.`);
  return ctx.stage("copy_paychecks_forward", { from_month: from, to_month: to }, `Copy paychecks from ${from} to ${to}`);
});

tool("manage_category", "Propose a category change: add a new one, rename, retire (kept on old transactions) or flag as a savings category. Only PROPOSED.",
  { action: { type: "string", enum: ["add", "rename", "retire", "set_savings"] }, name: { type: "string" }, new_name: { type: "string", description: "For rename." }, is_savings: { type: "boolean", description: "For add and set_savings." } },
  { required: ["action", "name"], write: true }, async (ctx, a, env) => {
    const all = await allCategories(env.s);
    const active = await getCategories(env.s, { kind: null });
    const name = String(a.name).trim();
    const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
    let args: Args;
    let summary: string;
    if (a.action === "add") {
      if (lower(active).includes(name.toLowerCase())) throw new ToolError(`Category '${name}' already exists.`);
      args = { action: "add", name, is_savings: asBool(a.is_savings ?? false, "is_savings") };
      summary = `Add category '${name}'`;
    } else if (a.action === "rename") {
      const old = pick(name, all, "category");
      if (!a.new_name || !String(a.new_name).trim()) throw new ToolError("rename needs 'new_name'.");
      if (lower(all).includes(String(a.new_name).trim().toLowerCase())) throw new ToolError(`A category named '${a.new_name}' already exists.`);
      args = { action: "rename", name: old, new_name: String(a.new_name).trim() };
      summary = `Rename category '${old}' to '${a.new_name}'`;
    } else if (a.action === "retire") {
      const old = pick(name, active, "category");
      args = { action: "retire", name: old };
      summary = `Retire category '${old}'`;
    } else if (a.action === "set_savings") {
      const old = pick(name, active, "category");
      args = { action: "set_savings", name: old, is_savings: asBool(a.is_savings ?? false, "is_savings") };
      summary = `Mark '${old}' as ${args.is_savings ? "a savings" : "not a savings"} category`;
    } else throw new ToolError("action must be add, rename, retire or set_savings.");
    return ctx.stage("manage_category", args, summary);
  });

tool("retrain_classifier", "Propose retraining the ML categorizer on the manual and imported labels. Only PROPOSED.", {}, { write: true }, async (ctx) => ctx.stage("retrain_classifier", {}, "Retrain the ML categorizer"));


// ---------------------------------------------------------------- periods, comparisons, income, imports
const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const p2 = (n: number) => String(n).padStart(2, "0");
const dayMs = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
const isoOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDaysIso = (iso: string, n: number) => isoOf(dayMs(iso) + n * 86_400_000);
const shiftMonth = (m: string, n: number) => { const t = +m.slice(0, 4) * 12 + (+m.slice(5, 7) - 1) + n; return `${Math.floor(t / 12)}-${p2((t % 12) + 1)}`; };
const lastDayOf = (m: string) => `${m}-${p2(new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate())}`;
const monthsIn = (start: string, end: string): string[] => { const out: string[] = []; for (let m = start.slice(0, 7); m <= end.slice(0, 7); m = shiftMonth(m, 1)) out.push(m); return out; };

export interface ResolvedPeriod { phrase: string; label: string; start_date: string; end_date: string; months: string[]; month: string | null; year: number | null; includes_today: boolean; note: string | null }

/** Turn a phrase like "last quarter" or "october 2025" into exact dates. Returns null when the phrase isn't understood. */
export function resolvePeriod(phraseIn: string, today: string): ResolvedPeriod | null {
  const phrase = phraseIn.trim().toLowerCase().replace(/\s+/g, " ");
  const cur = today.slice(0, 7);
  const year = +today.slice(0, 4);
  let start = "", end = "", label = phrase, note: string | null = null;
  let m: RegExpMatchArray | null;
  const full = (a: string, b: string, l: string) => { start = a; end = b; label = l; };
  if (phrase === "today") full(today, today, "today");
  else if (phrase === "yesterday") full(addDaysIso(today, -1), addDaysIso(today, -1), "yesterday");
  else if (phrase === "this month") full(`${cur}-01`, lastDayOf(cur), cur);
  else if (phrase === "last month" || phrase === "previous month") full(`${shiftMonth(cur, -1)}-01`, lastDayOf(shiftMonth(cur, -1)), shiftMonth(cur, -1));
  else if (phrase === "this year") full(`${year}-01-01`, `${year}-12-31`, String(year));
  else if (phrase === "last year" || phrase === "previous year") full(`${year - 1}-01-01`, `${year - 1}-12-31`, String(year - 1));
  else if (phrase === "year to date" || phrase === "ytd" || phrase === "so far this year") full(`${year}-01-01`, today, `${year} year to date`);
  else if (phrase === "this week" || phrase === "last week") {
    const dow = (new Date(dayMs(today)).getUTCDay() + 6) % 7; // Monday = 0
    const monday = addDaysIso(today, -dow - (phrase === "last week" ? 7 : 0));
    full(monday, addDaysIso(monday, 6), `${phrase} (Monday to Sunday)`);
  } else if (phrase === "this quarter" || phrase === "last quarter") {
    const q0 = Math.floor((+today.slice(5, 7) - 1) / 3) - (phrase === "last quarter" ? 1 : 0);
    const y = q0 < 0 ? year - 1 : year, q = (q0 + 4) % 4;
    full(`${y}-${p2(q * 3 + 1)}-01`, lastDayOf(`${y}-${p2(q * 3 + 3)}`), `Q${q + 1} ${y}`);
  } else if ((m = phrase.match(/^q([1-4])(?: (\d{4}))?$/))) {
    const y = m[2] ? +m[2] : year, q = +m[1]! - 1;
    full(`${y}-${p2(q * 3 + 1)}-01`, lastDayOf(`${y}-${p2(q * 3 + 3)}`), `Q${q + 1} ${y}`);
  } else if ((m = phrase.match(/^(?:last|past|previous) (\d{1,3}) (day|days|week|weeks)$/))) {
    const n = +m[1]! * (m[2]!.startsWith("week") ? 7 : 1);
    full(addDaysIso(today, -(n - 1)), today, `last ${m[1]} ${m[2]}`);
  } else if ((m = phrase.match(/^(?:last|past|previous) (\d{1,2}) months?$/))) {
    const n = +m[1]!;
    full(`${shiftMonth(cur, -n)}-01`, lastDayOf(shiftMonth(cur, -1)), `the ${n} full months before ${cur}`);
    note = "The current month is not included because it is still in progress; ask for it separately or use year to date.";
  } else if ((m = phrase.match(/^(\d{4})-(0[1-9]|1[0-2])$/))) full(`${m[1]}-${m[2]}-01`, lastDayOf(`${m[1]}-${m[2]}`), `${m[1]}-${m[2]}`);
  else if ((m = phrase.match(/^(\d{4})$/))) full(`${m[1]}-01-01`, `${m[1]}-12-31`, m[1]!);
  else if ((m = phrase.match(/^([a-z]{3,9})\.?(?: (\d{4}))?$/)) && MONTH_NAMES.findIndex((n) => n.startsWith(m![1]!) && m![1]!.length >= 3) >= 0) {
    const idx = MONTH_NAMES.findIndex((n) => n.startsWith(m![1]!));
    let y = m[2] ? +m[2] : year;
    if (!m[2] && idx + 1 > +today.slice(5, 7)) { y = year - 1; note = `No year was given, so the most recent past ${MONTH_NAMES[idx]![0]!.toUpperCase()}${MONTH_NAMES[idx]!.slice(1)} (${y}) was used.`; }
    const mm = `${y}-${p2(idx + 1)}`;
    full(`${mm}-01`, lastDayOf(mm), mm);
  } else return null;
  const includes = end >= today && start <= today;
  const endClamped = end > today ? today : end;
  const months = monthsIn(start, endClamped);
  const oneMonth = start.endsWith("-01") && end === lastDayOf(start.slice(0, 7));
  const oneYear = start.endsWith("-01-01") && end.endsWith("-12-31") && start.slice(0, 4) === end.slice(0, 4);
  return {
    phrase: phraseIn, label, start_date: start, end_date: end, months, month: oneMonth ? start.slice(0, 7) : null, year: oneYear ? +start.slice(0, 4) : null, includes_today: includes,
    note: [note, includes ? "This period is still in progress, so its totals so far are partial." : null, end > today ? "Part of this period is in the future." : null].filter(Boolean).join(" ") || null,
  };
}

tool("resolve_period", "Turn a phrase into exact dates: 'last month', 'this year', 'year to date', 'last quarter', 'Q3 2025', 'last 30 days', 'last 6 months', 'last week', 'october' or '2025'. Returns start_date, end_date, the months it covers and whether it is still in progress. Use it for any period you are not given in the calendar facts; never work dates out yourself.", { phrase: { type: "string" } }, { required: ["phrase"] }, async (_c, a, env) => {
  const r = resolvePeriod(String(a.phrase), todayFromEnv(env));
  if (!r) throw new ToolError(`I can't resolve '${a.phrase}'. Try: today, yesterday, this/last week, this/last month, this/last quarter, Q1-Q4 [year], this/last year, year to date, last N days/weeks/months, a month name [year], yyyy-mm or yyyy.`);
  return r;
});

tool("compare_periods", "Compare spending in two periods (each a phrase like 'last month' or 'q3 2025', a month yyyy-mm, or a year): totals, which is higher, the difference and percent change, and the categories that changed the most. Use it for 'compare', 'versus', 'why did it go up' and 'what changed' questions.",
  { period_a: { type: "string", description: "The earlier or baseline period." }, period_b: { type: "string", description: "The period to compare against it." }, field: FIELD_PROP, top_n: { type: "integer", description: "How many categories to list (default 8)." } },
  { required: ["period_a", "period_b"] }, async (_c, a, env) => {
    const today = todayFromEnv(env);
    const ra = resolvePeriod(String(a.period_a), today), rb = resolvePeriod(String(a.period_b), today);
    if (!ra) throw new ToolError(`I can't resolve period_a '${a.period_a}'. Use resolve_period to see what is understood.`);
    if (!rb) throw new ToolError(`I can't resolve period_b '${a.period_b}'. Use resolve_period to see what is understood.`);
    const field = asField(a.field ?? "my_share");
    const sums = async (r: ResolvedPeriod) => {
      const rows = await frame(env, { start_date: r.start_date, end_date: r.end_date });
      const by = new Map<string, number[]>();
      for (const t of rows) by.set(t.category_label, [...(by.get(t.category_label) ?? []), t[field]]);
      return { count: rows.length, total: sumPairwise(rows.map((t) => t[field])), by: new Map([...by].map(([k, v]) => [k, sumPairwise(v)])) };
    };
    const [x, y] = [await sums(ra), await sums(rb)];
    const cats = [...new Set([...x.by.keys(), ...y.by.keys()])];
    const changes = cats.map((category) => ({ category, [ra.label]: roundPy2(x.by.get(category) ?? 0), [rb.label]: roundPy2(y.by.get(category) ?? 0), change: roundPy2((y.by.get(category) ?? 0) - (x.by.get(category) ?? 0)) }))
      .sort((p, q) => Math.abs(q.change) - Math.abs(p.change)).slice(0, Math.max(1, asInt(a.top_n ?? 8, 8)));
    const diff = y.total - x.total;
    return {
      field, higher: Math.abs(diff) < 0.005 ? "same" : diff > 0 ? rb.label : ra.label,
      difference_b_minus_a: roundPy2(diff), percent_change: x.total ? roundPy(diff / x.total * 100, 1) : null,
      period_a: { label: ra.label, start_date: ra.start_date, end_date: ra.end_date, total: roundPy2(x.total), transactions: x.count, in_progress: ra.includes_today },
      period_b: { label: rb.label, start_date: rb.start_date, end_date: rb.end_date, total: roundPy2(y.total), transactions: y.count, in_progress: rb.includes_today },
      biggest_category_changes: changes,
      note: [ra.includes_today || rb.includes_today ? "One period is still in progress, so the comparison is not like for like." : null].filter(Boolean).join(" ") || null,
    };
  });

tool("income_summary", "Paycheck income month by month: gross, take-home, taxes, other deductions, 401k employee and employer match, commission, with totals. Defaults to this year so far. Carried-forward paychecks count in months with none saved.",
  { year: { type: "integer" }, months: { type: "integer", description: "Instead of a year: the most recent N months including this one." } }, {}, async (_c, a, env) => {
    const today = todayFromEnv(env);
    const n = Math.max(1, Math.min(60, asInt(a.months ?? 12, 12)));
    const list = a.months ? Array.from({ length: n }, (_, i) => shiftMonth(today.slice(0, 7), -(n - 1 - i))) : monthsOfYear(asInt(a.year ?? today.slice(0, 4), +today.slice(0, 4)), today);
    const rows: Array<{ month: string } & Awaited<ReturnType<typeof reports.paycheckSummary>>> = [];
    for (const month of list) rows.push({ month, ...(await reports.paycheckSummary(env.s, [month])) });
    const t = (k: keyof Awaited<ReturnType<typeof reports.paycheckSummary>>) => roundPy2(sumPairwise(rows.map((r) => r[k])));
    return { months_covered: list.length, totals: { gross: t("gross"), take_home: t("take_home"), taxes: t("taxes"), other_deductions: t("other"), retirement_employee: t("retirement"), employer_match: t("employer_match"), commission: t("commission") }, months: rows };
  });

tool("list_imports", "Recent import batches (CSV imports, bank syncs, manual entries, assistant additions): when, how many rows, which banks, date range and how many still need review. Use it to answer 'what did I import last' or to find rows from one import.",
  { limit: { type: "integer", description: "Default 10, max 50." } }, {}, async (_c, a, env) => {
    const limit = Math.max(1, Math.min(asInt(a.limit ?? 10, 10), 50));
    const rows = await env.s.all<{ import_batch: string; n: number; first_added: string | null; last_added: string | null; from_date: string; to_date: string; review: number; banks: string | null }>(
      `SELECT import_batch, COUNT(*) AS n, MIN(created_at) AS first_added, MAX(created_at) AS last_added, MIN(date) AS from_date, MAX(date) AS to_date,
              SUM(needs_review) AS review, GROUP_CONCAT(DISTINCT bank) AS banks FROM transactions WHERE import_batch IS NOT NULL
       GROUP BY import_batch ORDER BY MAX(created_at) DESC, MAX(id) DESC LIMIT ?`, [limit]);
    const kind = (b: string) => (b.startsWith("plaid-") ? "bank sync (Plaid)" : b.startsWith("manual-") ? "manual entry" : b.startsWith("assistant-") ? "added by the assistant" : "CSV import");
    return { batches: rows.map((r) => ({ batch: r.import_batch, kind: kind(r.import_batch), rows: r.n, imported_at: r.last_added, banks: r.banks ? r.banks.split(",") : [], first_transaction_date: r.from_date, last_transaction_date: r.to_date, still_need_review: r.review ?? 0 })) };
  });

tool("add_transaction", "Propose adding one transaction (negative amount = refund). Only PROPOSED; the user approves it in the UI. Look up bank and category names with get_overview first.",
  { date: { type: "string", description: "yyyy-mm-dd" }, description: { type: "string" }, amount: { type: "number" }, bank: { type: ["string", "null"] }, category: { type: ["string", "null"] }, shared: { type: "boolean" } },
  { required: ["date", "description", "amount"], write: true }, async (ctx, a, env) => {
    const date = asIso(a.date, "date");
    const description = String(a.description ?? "").trim();
    if (!description) throw new ToolError("description can't be empty.");
    const amount = roundPy2(asNum(a.amount, "amount"));
    const bank = a.bank === null || a.bank === undefined || a.bank === "" ? null : pick(a.bank, await getBanks(env.s), "bank");
    const category = a.category === null || a.category === undefined || a.category === "" ? null : pick(a.category, await getCategories(env.s), "category");
    const shared = a.shared === undefined ? false : asBool(a.shared, "shared");
    const row = { date, description, amount, bank, category, shared };
    return ctx.stage("add_transaction", row, `Add ${description} (${amount.toFixed(2)}) on ${date}`, [{ date, description, amount: amount.toFixed(2), bank: bank ?? "none", category: category ?? "none", shared: shared ? "True" : "False" }], 1);
  });

const PLAN_SCALARS = ["age", "retirementAge", "household", "filing", "magi", "hsaCoverage", "matchRatePct", "matchCapPct", "starterBasis", "deductible", "highInterestAprPct", "expectedReturnPct"] as const;
tool("set_planning_inputs", "Propose saving planning inputs the user told you (age, retirementAge, household single|partner|irregular, filing single|mfj, magi, hsaCoverage self|family|none, matchRatePct, matchCapPct, starterBasis one_month|deductible, deductible, highInterestAprPct, expectedReturnPct, essentialCategories as a list of category names). Use it when an analyst tool lists missing_inputs and the user supplies the value. Accounts, debts and goals are entered on the Planning page. Only PROPOSED.",
  { changes: { type: "object", properties: { ...Object.fromEntries(PLAN_SCALARS.map((k) => [k, { type: ["string", "number", "null"] }])), essentialCategories: { type: "array", items: { type: "string" } } } } }, { required: ["changes"], write: true }, async (ctx, a, env) => {
    const ch = a.changes;
    if (!ch || typeof ch !== "object" || Array.isArray(ch) || !Object.keys(ch).length) throw new ToolError("'changes' must be an object with at least one input.");
    const bad = Object.keys(ch).filter((k) => ![...PLAN_SCALARS, "essentialCategories"].includes(k as never));
    if (bad.length) throw new ToolError(`Can't set ${pyList(bad.sort())} here. Allowed: ${pyList([...PLAN_SCALARS, "essentialCategories"])}. Accounts, debts and goals are entered on the Planning page.`);
    const { loadProfile, normalizeProfile } = await import("../analyst/profile");
    const current = await loadProfile(env.s);
    const next: Args = { ...current, ...ch };
    if ("essentialCategories" in ch) {
      const cats = await getCategories(env.s);
      if (!Array.isArray(ch.essentialCategories)) throw new ToolError("essentialCategories must be a list of category names.");
      next.essentialCategories = ch.essentialCategories.map((c: unknown) => pick(c, cats, "category"));
    }
    try { normalizeProfile(next); } catch (e) { throw new ToolError(e instanceof Error ? e.message : String(e)); }
    const preview = Object.keys(ch).map((k) => ({ input: k, value: `${label((current as Args)[k])} -> ${label(next[k])}` }));
    return ctx.stage("set_planning_inputs", { changes: Object.fromEntries(Object.keys(ch).map((k) => [k, next[k]])) }, `Set planning input(s): ${Object.keys(ch).join(", ")}`, preview, Object.keys(ch).length);
  });

// ---------------------------------------------------------------- applying approved actions
type Executor = (a: Args, env: ToolEnv) => Promise<string>;
const EXECUTORS: Record<string, Executor> = {
  update_transactions: async (a, env) => `Updated ${await updateTransactions(env.s, a.ids, a.changes, todayOf(env))} transaction(s).`,
  delete_transactions: async (a, env) => `Deleted ${await deleteTransactions(env.s, a.ids)} transaction(s).`,
  confirm_review: async (a, env) => {
    for (const it of a.items) await setCategory(env.s, it.id, it.category);
    return `Confirmed ${a.items.length} review-queue item(s).`;
  },
  set_budget: async (a, env) => {
    if (!(await fetchBudgets(env.s, a.month)).length) {
      // keep the other categories' inherited amounts instead of dropping them
      const eff = await effectiveBudget(env.s, a.month);
      if (eff.length) await copyBudgetForward(env.s, eff[0]!.month, a.month);
    }
    for (const [c, amt] of Object.entries(a.amounts)) await setBudget(env.s, a.month, c, amt as number);
    return `Saved ${Object.keys(a.amounts).length} budget amount(s) for ${a.month}.`;
  },
  copy_budget_forward: async (a, env) => `Copied ${await copyBudgetForward(env.s, a.from_month, a.to_month)} budget row(s).`,
  set_paycheck_line: async (a, env) => {
    let lines: PaycheckLine[] = await fetchPaychecks(env.s, a.month);
    if (!lines.length) lines = await effectivePaychecks(env.s, a.month);
    const hit = (l: PaycheckLine) => l.period === a.period && l.category === a.category && l.subcategory === a.subcategory;
    if (!lines.some(hit)) throw new Error("That paycheck line no longer exists.");
    await savePaychecks(env.s, a.month, lines.map((l) => ({ period: l.period, category: l.category, subcategory: l.subcategory, amount: hit(l) ? a.amount : l.amount })));
    return `Saved paycheck line ${a.category}/${a.subcategory} for ${a.month}.`;
  },
  copy_paychecks_forward: async (a, env) => `Copied ${await copyPaychecksForward(env.s, a.from_month, a.to_month)} paycheck line(s).`,
  manage_category: async (a, env) => {
    if (a.action === "add") {
      await addCategory(env.s, a.name, "expense", a.is_savings);
      return `Added category '${a.name}'.`;
    }
    if (a.action === "rename") {
      await renameCategory(env.s, a.name, a.new_name);
      return `Renamed '${a.name}' to '${a.new_name}' (transactions and budgets updated).`;
    }
    if (a.action === "retire") {
      await deactivateCategory(env.s, a.name);
      return `Retired '${a.name}'.`;
    }
    await setCategorySavings(env.s, a.name, a.is_savings);
    return `Updated the savings flag on '${a.name}'.`;
  },
  add_transaction: async (a, env) => {
    const n = await insertTransactions(env.s, [{ date: a.date, description: a.description, amount: a.amount, bank: a.bank, category: a.category, cat_source: a.category ? "manual" : null, cat_confidence: a.category ? 1 : null, shared: a.shared ? 1 : 0 }], `assistant-${todayOf(env)}`);
    return `Added ${n} transaction.`;
  },
  set_planning_inputs: async (a, env) => {
    const { loadProfile, saveProfile } = await import("../analyst/profile");
    await saveProfile(env.s, { ...(await loadProfile(env.s)), ...a.changes });
    return `Saved ${Object.keys(a.changes).length} planning input(s).`;
  },
  retrain_classifier: async (_a, env) => {
    const m = await trainClassifier(env.s, env.cfg ?? DEFAULT_CONFIG);
    return `Trained on ${m.rows} rows, ${m.categories} categories. CV accuracy: ${m.cv_accuracy != null ? `${(m.cv_accuracy * 100).toFixed(1)}%` : "n/a"}.`;
  },
};

/** Run an approved action against the database. Returns [ok, message] and records both on the action. */
export async function applyAction(action: Action, env: ToolEnv): Promise<[boolean, string]> {
  if (action.status !== "pending") return [false, `Action ${action.id} is already ${action.status}.`];
  try {
    const message = await EXECUTORS[action.tool]!(action.args, env);
    Object.assign(action, { status: "applied", result: message });
    return [true, message];
  } catch (e) {
    Object.assign(action, { status: "failed", result: `${e instanceof Error ? e.name : "Error"}: ${e instanceof Error ? e.message : e}` });
    return [false, action.result!];
  }
}

export function rejectAction(action: Action): void {
  if (action.status === "pending") Object.assign(action, { status: "rejected", result: "Rejected by the user." });
}

/** Tool output as the text the grounding check searches for numbers in. */
export const evidenceText = (result: unknown): string => JSON.stringify(result);
