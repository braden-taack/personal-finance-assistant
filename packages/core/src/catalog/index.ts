/**
 * The product catalog: dated facts (rates, fees, limits) with a source link, never rankings, because many published
 * rankings are partly sponsored. Read by the assistant and the planning tools instead of model memory. A weekly task or
 * a person refreshes catalog.json; anything older than `staleAfterDays` is flagged wherever it is shown.
 */
import { daysBetween, isIsoDate } from "../dates";
import data from "./catalog.json";

export type CatalogKind = "benchmark" | "savings" | "ibond" | "card";
export const REWARD_CATEGORIES = ["dining", "groceries", "gas", "travel", "other"] as const;

export interface CatalogEntry {
  id: string;
  kind: CatalogKind;
  name: string;
  /** The date these facts were last checked against the source. */
  asOf: string;
  source: string;
  notes?: string;
  // savings accounts and benchmark rates
  apyPct?: number;
  minimum?: number;
  monthlyFee?: number;
  insurer?: "FDIC" | "NCUA" | null;
  promo?: boolean;
  promoEnds?: string;
  conditions?: string;
  // I bonds
  fixedRatePct?: number;
  compositeRatePct?: number;
  purchaseLimitPerYear?: number;
  limitSource?: string;
  // cards
  annualFee?: number;
  rewardUnit?: "cashback" | "points";
  /** Effective reward as a percent of spend, by reward category; "other" is the default for everything else. */
  rewardsPct?: Partial<Record<(typeof REWARD_CATEGORIES)[number], number>>;
  signupBonusValue?: number;
  /** The entry is missing facts the tools need; they skip it and say so. */
  incomplete?: boolean;
}

export interface Catalog {
  version: number;
  staleAfterDays: number;
  rewardCategoryMap: Record<string, (typeof REWARD_CATEGORIES)[number]>;
  entries: CatalogEntry[];
}

export const CATALOG = data as unknown as Catalog;

/** Problems that make a catalog unusable (shape, dates, links, duplicate ids). Empty when it is fine. */
export function validateCatalog(c: Catalog): string[] {
  const errs: string[] = [];
  const ids = new Set<string>();
  if (!Number.isFinite(c.staleAfterDays) || c.staleAfterDays <= 0) errs.push("staleAfterDays must be a positive number.");
  for (const [cat, rc] of Object.entries(c.rewardCategoryMap)) if (!(REWARD_CATEGORIES as readonly string[]).includes(rc)) errs.push(`rewardCategoryMap: "${cat}" maps to unknown reward category "${rc}".`);
  for (const e of c.entries) {
    const w = (m: string) => errs.push(`${e.id || "(no id)"}: ${m}`);
    if (!e.id) w("missing id");
    if (ids.has(e.id)) w("duplicate id");
    ids.add(e.id);
    if (!["benchmark", "savings", "ibond", "card"].includes(e.kind)) w(`unknown kind "${e.kind}"`);
    if (!e.name?.trim()) w("missing name");
    if (!isIsoDate(e.asOf ?? "")) w("asOf must be a date like 2026-11-25");
    if (!/^https?:\/\//.test(e.source ?? "")) w("source must be a link");
    if (e.promoEnds !== undefined && !isIsoDate(e.promoEnds)) w("promoEnds must be a date");
    const pct = (k: "apyPct" | "fixedRatePct" | "compositeRatePct") => e[k] !== undefined && !(e[k]! >= 0 && e[k]! <= 100) && w(`${k} must be between 0 and 100`);
    pct("apyPct"); pct("fixedRatePct"); pct("compositeRatePct");
    if ((e.kind === "savings" || e.kind === "benchmark") && e.apyPct === undefined) w("needs apyPct");
    if (e.kind === "ibond" && (e.fixedRatePct === undefined || e.compositeRatePct === undefined || e.purchaseLimitPerYear === undefined)) w("needs fixedRatePct, compositeRatePct and purchaseLimitPerYear");
    if (e.kind === "card") {
      if (e.annualFee === undefined || e.annualFee < 0) w("needs annualFee");
      if (!e.incomplete && (!e.rewardsPct || e.rewardsPct.other === undefined)) w('needs rewardsPct with an "other" rate (or mark it incomplete)');
      for (const [k, v] of Object.entries(e.rewardsPct ?? {})) if (!(REWARD_CATEGORIES as readonly string[]).includes(k) || !(v! >= 0 && v! <= 100)) w(`rewardsPct.${k} is not valid`);
    }
  }
  return errs;
}

export interface CatalogView extends CatalogEntry {
  age_days: number;
  stale: boolean;
}

/** Entries with their age and a stale flag as of `today`. */
export function catalogView(today: string, c: Catalog = CATALOG): CatalogView[] {
  return c.entries.map((e) => {
    const age = daysBetween(today, e.asOf);
    return { ...e, age_days: age, stale: age > c.staleAfterDays };
  });
}

export function catalogStatus(today: string, c: Catalog = CATALOG) {
  const v = catalogView(today, c);
  return { entries: v.length, stale: v.filter((e) => e.stale).map((e) => e.id), oldest_as_of: v.map((e) => e.asOf).sort()[0] ?? null, stale_after_days: c.staleAfterDays, newest_as_of: v.map((e) => e.asOf).sort().at(-1) ?? null };
}
