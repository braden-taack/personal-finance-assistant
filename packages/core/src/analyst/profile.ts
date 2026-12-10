/**
 * The facts only the owner knows (balances, debts, employer match, goals...). Stored as one JSON document in the
 * `settings` table so the database schema stays as it was. Every field is optional; tools say what they're missing.
 */
import { getSetting, setSetting } from "../repo";
import type { Storage } from "../storage/types";

export const PLAN_STEPS = ["essentials", "starter_fund", "match", "high_interest_debt", "full_fund", "roth_hsa", "raise_401k", "taxable"] as const;
export type PlanStep = (typeof PLAN_STEPS)[number];

export const PLAN_STEP_LABELS: Record<PlanStep, string> = {
  essentials: "Essentials and minimum payments",
  starter_fund: "Starter emergency fund",
  match: "401(k) up to the full employer match",
  high_interest_debt: "High-interest debt",
  full_fund: "Full emergency fund",
  roth_hsa: "Roth IRA and HSA, if eligible",
  raise_401k: "Raise 401(k) contributions toward the annual limit",
  taxable: "Taxable investing and other goals",
};

export type AccountKind = "cash" | "emergency" | "savings" | "retirement" | "brokerage" | "hsa" | "other";
export const ACCOUNT_KINDS: readonly AccountKind[] = ["cash", "emergency", "savings", "retirement", "brokerage", "hsa", "other"];

export interface Profile {
  age: number | null;
  retirementAge: number | null;
  /** Sets the emergency-fund months: single 3, partner/dependents 6, sole or irregular earner 9. */
  household: "single" | "partner" | "irregular" | null;
  filing: "single" | "mfj" | null;
  /** Modified adjusted gross income, for the Roth IRA phase-out. */
  magi: number | null;
  hsaCoverage: "self" | "family" | "none" | null;
  /** Employer matches this percent of what you contribute (e.g. 50)... */
  matchRatePct: number | null;
  /** ...on contributions up to this percent of salary (e.g. 6). */
  matchCapPct: number | null;
  starterBasis: "one_month" | "deductible";
  deductible: number | null;
  highInterestAprPct: number;
  /** Nominal annual return used for the middle retirement scenario and the fee comparison. */
  expectedReturnPct: number;
  accounts: Array<{ name: string; kind: AccountKind; balance: number; apyPct?: number }>;
  debts: Array<{ name: string; kind: "card" | "loan"; balance: number; aprPct: number; minPayment: number; limit?: number }>;
  holdings: Array<{ name: string; assetClass: string; value: number; expenseRatioPct?: number }>;
  targetAllocation: Record<string, number>;
  goals: Array<{ name: string; target: number; byDate: string; saved: number; apyPct?: number }>;
  sinkingFunds: Array<{ name: string; amount: number; dueMonth: number }>;
  essentialCategories: string[];
  planOrder: PlanStep[];
  /** Year-to-date contributions that can't be read from the paychecks table. */
  ytd: { contrib401k?: number; ira?: number; hsa?: number };
}

export const DEFAULT_PROFILE: Profile = {
  age: null, retirementAge: null, household: null, filing: null, magi: null, hsaCoverage: null, matchRatePct: null, matchCapPct: null,
  starterBasis: "one_month", deductible: null, highInterestAprPct: 8, expectedReturnPct: 6,
  accounts: [], debts: [], holdings: [], targetAllocation: {}, goals: [], sinkingFunds: [], essentialCategories: [],
  planOrder: [...PLAN_STEPS], ytd: {},
};

const KEY = "analyst_profile";
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const list = <T>(v: unknown, f: (x: Record<string, unknown>) => T | null): T[] => (Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? f(x as Record<string, unknown>) : null)).filter((x): x is T => x !== null) : []);
const str = (v: unknown) => String(v ?? "").trim();
const pos = (v: unknown, name: string): number => {
  const n = num(v);
  if (n === null || n < 0) throw new Error(`${name} must be a number that isn't negative.`);
  return n;
};

/** Clean up whatever came in (from the UI or storage) into a valid profile. Throws a readable message on bad input. */
export function normalizeProfile(raw: unknown): Profile {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const oneOf = <T extends string>(v: unknown, opts: readonly T[]): T | null => (opts.includes(v as T) ? (v as T) : null);
  const pct = (v: unknown, name: string) => {
    const n = num(v);
    if (n !== null && (n < 0 || n > 100)) throw new Error(`${name} must be between 0 and 100.`);
    return n;
  };
  const order = Array.isArray(r.planOrder) ? (r.planOrder as unknown[]).filter((x): x is PlanStep => (PLAN_STEPS as readonly string[]).includes(x as string)) : [];
  const alloc: Record<string, number> = Object.fromEntries(Object.entries((r.targetAllocation as object) ?? {}).map(([k, v]) => [str(k), pos(v, `Target for ${k}`)]).filter(([k]) => k));
  if (Object.keys(alloc).length && Math.abs((Object.values(alloc) as number[]).reduce((a, b) => a + b, 0) - 100) > 0.5) throw new Error("The target allocation must add up to 100%.");
  const goals = list(r.goals, (g) => {
    const by = str(g.byDate);
    if (!str(g.name)) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(by)) throw new Error(`Goal "${str(g.name)}" needs a date like 2027-06-30.`);
    return { name: str(g.name), target: pos(g.target, "Goal target"), byDate: by, saved: pos(g.saved ?? 0, "Goal saved"), ...(num(g.apyPct) !== null ? { apyPct: num(g.apyPct)! } : {}) };
  });
  return {
    age: num(r.age), retirementAge: num(r.retirementAge),
    household: oneOf(r.household, ["single", "partner", "irregular"] as const), filing: oneOf(r.filing, ["single", "mfj"] as const), magi: num(r.magi),
    hsaCoverage: oneOf(r.hsaCoverage, ["self", "family", "none"] as const),
    matchRatePct: pct(r.matchRatePct, "Match rate"), matchCapPct: pct(r.matchCapPct, "Match cap"),
    starterBasis: oneOf(r.starterBasis, ["one_month", "deductible"] as const) ?? "one_month", deductible: num(r.deductible),
    highInterestAprPct: num(r.highInterestAprPct) ?? DEFAULT_PROFILE.highInterestAprPct, expectedReturnPct: num(r.expectedReturnPct) ?? DEFAULT_PROFILE.expectedReturnPct,
    accounts: list(r.accounts, (a) => (str(a.name) ? { name: str(a.name), kind: oneOf(a.kind, ACCOUNT_KINDS) ?? "other", balance: num(a.balance) ?? 0, ...(num(a.apyPct) !== null ? { apyPct: num(a.apyPct)! } : {}) } : null)),
    debts: list(r.debts, (d) => (str(d.name) ? { name: str(d.name), kind: d.kind === "loan" ? "loan" : "card", balance: pos(d.balance ?? 0, "Debt balance"), aprPct: pos(d.aprPct ?? 0, "APR"), minPayment: pos(d.minPayment ?? 0, "Minimum payment"), ...(num(d.limit) !== null ? { limit: num(d.limit)! } : {}) } : null)),
    holdings: list(r.holdings, (h) => (str(h.name) ? { name: str(h.name), assetClass: str(h.assetClass) || "Other", value: pos(h.value ?? 0, "Holding value"), ...(num(h.expenseRatioPct) !== null ? { expenseRatioPct: num(h.expenseRatioPct)! } : {}) } : null)),
    targetAllocation: alloc, goals,
    sinkingFunds: list(r.sinkingFunds, (f) => {
      const m = num(f.dueMonth);
      if (!str(f.name)) return null;
      if (m === null || m < 1 || m > 12 || !Number.isInteger(m)) throw new Error(`"${str(f.name)}" needs a due month from 1 to 12.`);
      return { name: str(f.name), amount: pos(f.amount, "Amount"), dueMonth: m };
    }),
    essentialCategories: Array.isArray(r.essentialCategories) ? [...new Set((r.essentialCategories as unknown[]).map(str).filter(Boolean))] : [],
    planOrder: order.length ? [...order, ...PLAN_STEPS.filter((x) => !order.includes(x))] : [...PLAN_STEPS],
    ytd: { ...(num((r.ytd as Record<string, unknown>)?.contrib401k) !== null ? { contrib401k: num((r.ytd as Record<string, unknown>).contrib401k)! } : {}), ...(num((r.ytd as Record<string, unknown>)?.ira) !== null ? { ira: num((r.ytd as Record<string, unknown>).ira)! } : {}), ...(num((r.ytd as Record<string, unknown>)?.hsa) !== null ? { hsa: num((r.ytd as Record<string, unknown>).hsa)! } : {}) },
  };
}

export async function loadProfile(s: Storage): Promise<Profile> {
  const json = await getSetting(s, KEY);
  if (!json) return { ...DEFAULT_PROFILE, planOrder: [...PLAN_STEPS] };
  try {
    return normalizeProfile(JSON.parse(json));
  } catch {
    return { ...DEFAULT_PROFILE, planOrder: [...PLAN_STEPS] };
  }
}

export async function saveProfile(s: Storage, raw: unknown): Promise<Profile> {
  const p = normalizeProfile(raw);
  await setSetting(s, KEY, JSON.stringify(p));
  return p;
}
