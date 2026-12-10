/** Small statistics helpers that reproduce what pandas/numpy return, to the digits the tools report. */
import { sumKahan, sumPairwise } from "../text";

/** Series.mean(): pairwise sum / n. */
export const mean = (a: readonly number[]): number => sumPairwise(a) / a.length;

/** groupby().mean(): a compensated sum / n. */
export const groupMean = (a: readonly number[]): number => sumKahan(a) / a.length;

export function median(a: readonly number[]): number {
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Least-squares slope of y against 0..n-1 (numpy.polyfit(x, y, 1)[0]). */
export function slope(y: readonly number[]): number {
  const n = y.length;
  const xm = (n - 1) / 2;
  const ym = sumPairwise(y) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - xm) * (y[i]! - ym);
    den += (i - xm) ** 2;
  }
  return num / den;
}

/** First index of the maximum / minimum (pandas idxmax / idxmin). */
export const argMax = (a: readonly number[]) => a.reduce((b, v, i) => (v > a[b]! ? i : b), 0);
export const argMin = (a: readonly number[]) => a.reduce((b, v, i) => (v < a[b]! ? i : b), 0);

/** Months between two yyyy-mm strings, inclusive (pd.period_range). */
export function monthRange(lo: string, hi: string): string[] {
  const out: string[] = [];
  let y = +lo.slice(0, 4);
  let m = +lo.slice(5, 7);
  const end = +hi.slice(0, 4) * 12 + +hi.slice(5, 7);
  while (y * 12 + m <= end) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) (m = 1), y++;
  }
  return out;
}
