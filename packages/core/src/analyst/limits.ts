/**
 * Contribution limits and thresholds the tools use. Editable data, not code: replace the values (and `asOf`/`sources`)
 * each November when the IRS announces next year's numbers. Values and sources below are from the owner's plan
 * (docs/PLAN.md, "2026 limits", checked 2026-11-25); they have not been re-verified since.
 */
export interface Limits {
  year: number;
  asOf: string;
  sources: Record<string, string>;
  employee401k: { limit: number; catchUp50: number; catchUp60to63: number };
  ira: { limit: number; catchUp50: number };
  /** Roth IRA direct-contribution income phase-out (MAGI). */
  rothPhaseOut: { single: [number, number]; mfj: [number, number] };
  hsa: { self: number; family: number; catchUp55: number };
}

export const LIMITS_2026: Limits = {
  year: 2026,
  asOf: "2026-11-25",
  sources: {
    "401k": "https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500",
    ira: "https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500",
    rothPhaseOut: "https://www.irs.gov/node/152316",
    hsa: "https://www.kiplinger.com/taxes/irs-unveils-new-hsa-limits",
  },
  employee401k: { limit: 24_500, catchUp50: 8_000, catchUp60to63: 11_250 },
  ira: { limit: 7_500, catchUp50: 1_100 },
  rothPhaseOut: { single: [153_000, 168_000], mfj: [242_000, 252_000] },
  hsa: { self: 4_400, family: 8_750, catchUp55: 1_000 },
};

/** The limits for `year`, or the newest known set with `stale: true` when the year has moved on. */
export function limitsFor(year: number, all: readonly Limits[] = [LIMITS_2026]): { limits: Limits; stale: boolean } {
  const exact = all.find((l) => l.year === year);
  if (exact) return { limits: exact, stale: false };
  return { limits: [...all].sort((a, b) => b.year - a.year)[0]!, stale: true };
}

export function limit401k(l: Limits, age: number | null): number {
  const k = l.employee401k;
  if (age === null) return k.limit;
  if (age >= 60 && age <= 63) return k.limit + k.catchUp60to63;
  if (age >= 50) return k.limit + k.catchUp50;
  return k.limit;
}
export const limitIra = (l: Limits, age: number | null) => l.ira.limit + (age !== null && age >= 50 ? l.ira.catchUp50 : 0);
export const limitHsa = (l: Limits, cover: "self" | "family", age: number | null) => (cover === "family" ? l.hsa.family : l.hsa.self) + (age !== null && age >= 55 ? l.hsa.catchUp55 : 0);

/** Roth IRA contribution limit after the income phase-out (linear reduction across the range). */
export function rothLimit(l: Limits, base: number, filing: "single" | "mfj", magi: number): number {
  const [lo, hi] = l.rothPhaseOut[filing];
  if (magi <= lo) return base;
  if (magi >= hi) return 0;
  return Math.max(0, Math.round((base * (1 - (magi - lo) / (hi - lo))) / 10) * 10); // IRS rounds up to the next $10 in practice; here to the nearest
}
