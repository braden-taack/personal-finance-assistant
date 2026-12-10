/**
 * Analyses that compare the owner's own numbers with the dated product catalog. They report facts and arithmetic, never
 * a ranking or a recommendation, always with the as-of date and source of every catalog row used, and they flag stale rows.
 */
import { CATALOG, REWARD_CATEGORIES, catalogStatus, catalogView, type Catalog, type CatalogView } from "../catalog";
import { savingsCategories } from "../repo";
import * as reports from "../reports";
import { monthsOfYear } from "../dates";
import { roundPy2, sumPairwise } from "../text";
import { addMonths } from "./calc";
import { loadProfile } from "./profile";
import { envelope, type AnalystEnv, type Missing } from "./toolkit";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = Record<string, any>;
const r2 = roundPy2;
const sum = (a: readonly number[]) => sumPairwise([...a]);
const cite = (e: CatalogView) => ({ id: e.id, name: e.name, as_of: e.asOf, age_days: e.age_days, stale: e.stale, source: e.source });
const LIQUID = ["cash", "emergency", "savings"];

export async function catalogOverview(env: AnalystEnv, _a: object = {}, cat: Catalog = CATALOG): Promise<Out> {
  const today = env.today();
  return envelope("catalog_overview", env, {}, [
    "The catalog holds dated facts (rates, fees, limits) with a source link, not rankings or recommendations. It is only as current as its as-of dates.",
    `Entries older than ${cat.staleAfterDays} days are flagged stale and should be re-checked at the source before acting on them.`,
  ], [], { status: catalogStatus(today, cat), entries: catalogView(today, cat).map(({ asOf, ...e }) => ({ ...e, as_of: asOf })) });
}

function savingsCandidates(today: string, cat: Catalog) {
  return catalogView(today, cat).filter((e) => (e.kind === "savings" || e.kind === "benchmark") && e.apyPct !== undefined);
}

export async function rateCompare(env: AnalystEnv, _a: object = {}, cat: Catalog = CATALOG): Promise<Out> {
  const p = await loadProfile(env.s);
  const cands = savingsCandidates(env.today(), cat);
  const accounts = p.accounts.filter((a) => LIQUID.includes(a.kind) && a.balance > 0);
  const missing: Missing[] = accounts.length ? [] : [{ field: "accounts", why: "Add your cash, emergency and savings accounts with balances and APY." }];
  for (const a of accounts) if (a.apyPct === undefined) missing.push({ field: `accounts: ${a.name} apyPct`, why: "Its current APY (0 is assumed in the comparison until you enter it)." });
  const rows = accounts.map((a) => {
    const cur = a.apyPct ?? 0;
    const options = cands.map((c) => {
      const eligible = c.minimum === undefined || a.balance >= c.minimum;
      const extra = (a.balance * (c.apyPct! - cur)) / 100 - (c.monthlyFee ?? 0) * 12;
      return { ...cite(c), kind: c.kind === "benchmark" ? "reference rate (not a product)" : "account", apy_pct: c.apyPct, promotional: !!c.promo, conditions: c.conditions ?? null, minimum: c.minimum ?? null, meets_minimum: eligible, extra_interest_per_year: r2(extra) };
    }).sort((x, y) => y.extra_interest_per_year - x.extra_interest_per_year);
    return { account: a.name, balance: r2(a.balance), current_apy_pct: a.apyPct ?? null, options };
  });
  const ib = catalogView(env.today(), cat).find((e) => e.kind === "ibond");
  return envelope("rate_compare", env, { accounts: rows.length, catalog_entries_used: cands.length }, [
    "extra_interest_per_year = balance x (listed APY - your current APY) - monthly fees x 12, before taxes. Rates change and can drop after you open an account.",
    "Promotional rates are shown but flagged: the rate after the promotion is not in the catalog, and they often come with conditions (linked checking, deposits).",
    "Reference rates come from published lists, not from a specific account you can open. Check the source before acting.",
    "This lists facts; it doesn't rank or recommend an institution. Insurance status (FDIC/NCUA) is only shown when the catalog has it.",
  ], missing, {
    accounts: rows,
    i_bond: ib ? { ...cite(ib), fixed_rate_pct: ib.fixedRatePct, composite_rate_pct: ib.compositeRatePct, purchase_limit_per_year: ib.purchaseLimitPerYear, notes: ib.notes } : null,
    catalog_status: catalogStatus(env.today(), cat),
  });
}

export async function idleCashCost(env: AnalystEnv, _a: object = {}, cat: Catalog = CATALOG): Promise<Out> {
  const p = await loadProfile(env.s);
  const cands = savingsCandidates(env.today(), cat).filter((c) => !c.promo);
  const ref = [...cands].sort((x, y) => y.apyPct! - x.apyPct!)[0];
  const accounts = p.accounts.filter((a) => LIQUID.includes(a.kind) && a.balance > 0);
  const missing: Missing[] = accounts.length ? [] : [{ field: "accounts", why: "Add your cash, emergency and savings accounts with balances and APY." }];
  if (!ref) missing.push({ field: "catalog", why: "The catalog has no non-promotional savings rate to compare with." });
  const rows = ref ? accounts.map((a) => {
    const cur = a.apyPct ?? 0;
    return { account: a.name, balance: r2(a.balance), current_apy_pct: a.apyPct ?? null, yearly_cost_vs_reference: r2(Math.max(0, (a.balance * (ref.apyPct! - cur)) / 100)), reference_minimum: ref.minimum ?? null, meets_reference_minimum: ref.minimum === undefined || a.balance >= ref.minimum };
  }) : [];
  return envelope("idle_cash_cost", env, { accounts: rows.length, reference: ref ? cite(ref) : null, reference_apy_pct: ref?.apyPct ?? null }, [
    "Cost = balance x (reference APY - current APY) per year, if the account earns less. The reference is the highest NON-promotional rate in the catalog.",
    "A published reference rate isn't necessarily open to you, and it may carry a minimum balance. Rates move; interest is before taxes.",
    "Cash you need for bills or as an emergency fund still has to be reachable; this is about where it sits, not how much to keep.",
  ], missing, { total_yearly_cost: r2(sum(rows.map((r) => r.yearly_cost_vs_reference))), accounts: rows, catalog_status: catalogStatus(env.today(), cat) });
}

export async function cardRewardsOptimizer(env: AnalystEnv, _a: object = {}, cat: Catalog = CATALOG): Promise<Out> {
  const today = env.today();
  const months = Array.from({ length: 12 }, (_, i) => addMonths(`${today.slice(0, 7)}-01`, -(12 - i))).filter((m) => m < today.slice(0, 7)).slice(-12);
  const window = months.length ? months : monthsOfYear(+today.slice(0, 4), today);
  const tx = await reports.expensesFor(env.s, window);
  const savings = new Set(await savingsCategories(env.s));
  const spend: Record<string, number> = Object.fromEntries(REWARD_CATEGORIES.map((c) => [c, 0]));
  for (const t of tx) {
    if (savings.has(t.category!)) continue;
    const rc = cat.rewardCategoryMap[t.category!] ?? "other";
    spend[rc]! += t.amount; // rewards are earned on the full amount charged, not on my share of a shared expense
  }
  const years = Math.max(1, window.length) / 12;
  const annual = (rc: string) => spend[rc]! / years;
  const cards = catalogView(today, cat).filter((e) => e.kind === "card");
  const complete = cards.filter((c) => !c.incomplete && c.rewardsPct);
  const rate = (c: CatalogView, rc: string) => c.rewardsPct![rc as (typeof REWARD_CATEGORIES)[number]] ?? c.rewardsPct!.other ?? 0;
  const rows = complete.map((c) => {
    const by = REWARD_CATEGORIES.map((rc) => ({ reward_category: rc, annual_spend: r2(annual(rc)), rate_pct: rate(c, rc), rewards: r2((annual(rc) * rate(c, rc)) / 100) }));
    const gross = sum(by.map((b) => b.rewards));
    return { ...cite(c), annual_fee: c.annualFee, reward_unit: c.rewardUnit, annual_rewards: r2(gross), net_of_annual_fee: r2(gross - (c.annualFee ?? 0)), sign_up_bonus_value: c.signupBonusValue ?? null, by_category: by };
  }).sort((x, y) => y.net_of_annual_fee - x.net_of_annual_fee);
  const winners = new Map<string, CatalogView>();
  for (const rc of REWARD_CATEGORIES) {
    const best = [...complete].sort((x, y) => rate(y, rc) - rate(x, rc))[0];
    if (best && annual(rc) > 0) winners.set(rc, best);
  }
  const used = new Set([...winners.values()].map((c) => c.id));
  const split = complete.length ? {
    cards_used: [...used].map((id) => complete.find((c) => c.id === id)!.name),
    annual_rewards: r2(sum([...winners].map(([rc, c]) => (annual(rc) * rate(c, rc)) / 100))),
    annual_fees: r2(sum(complete.filter((c) => used.has(c.id)).map((c) => c.annualFee ?? 0))),
    net: r2(sum([...winners].map(([rc, c]) => (annual(rc) * rate(c, rc)) / 100)) - sum(complete.filter((c) => used.has(c.id)).map((c) => c.annualFee ?? 0))),
  } : null;
  return envelope("card_rewards_optimizer", env, { months_of_spending: window.length, annual_spend_by_reward_category: Object.fromEntries(REWARD_CATEGORIES.map((c) => [c, r2(annual(c))])), cards_compared: rows.length }, [
    "Spending is the last 12 complete months (or this year so far if there is less), excluding savings categories, grouped into reward categories by the catalog's category map; anything unmapped counts as other.",
    "Rewards use the full amount charged, even for shared expenses. All spending is assumed to be card-eligible, which isn't true of rent paid by check or transfer.",
    "Net = yearly rewards minus the annual fee. Sign-up bonuses are one-time and listed separately, not annualized. Point values are only as good as the catalog's effective percent.",
    "Caps, rotating categories, foreign fees, interest charged if you carry a balance and any effect on your credit are not modelled. This compares arithmetic and doesn't recommend a card.",
  ], complete.length ? [] : [{ field: "catalog (cards)", why: "No card in the catalog has complete reward rates." }], {
    cards: rows, best_card_per_category_combined: split,
    skipped_incomplete: cards.filter((c) => c.incomplete || !c.rewardsPct).map((c) => ({ ...cite(c), why: c.notes ?? "Reward rates not captured." })), catalog_status: catalogStatus(today, cat),
  });
}

export const CATALOG_FUNCTIONS = { catalog_overview: catalogOverview, rate_compare: rateCompare, idle_cash_cost: idleCashCost, card_rewards_optimizer: cardRewardsOptimizer } as const;
