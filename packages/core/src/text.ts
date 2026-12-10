import { SAVINGS_TRANSFER_RULES, TRANSFER_PATTERNS } from "./config/defaults";

/** Strip noise common in bank descriptions (store numbers, dates, long digit runs). Port of classifier.clean. */
export function cleanDescription(desc: string): string {
  let d = desc.toLowerCase();
  d = d.replace(/\d{2}\/\d{2}(\/\d{2,4})?/g, " ");
  d = d.replace(/#?\d{3,}/g, " ");
  d = d.replace(/[^a-z&' ]/g, " ");
  return d.replace(/\s+/g, " ").trim();
}

const savingsRegexes = Object.entries(SAVINGS_TRANSFER_RULES).map(([p, cat]) => [new RegExp(p, "i"), cat] as const);
const transferRegexes = TRANSFER_PATTERNS.map((p) => new RegExp(p, "i"));

/** Category for legitimate savings moves (e.g. Fidelity "Investing Transfer"), else null. */
export function savingsRule(description: string): string | null {
  for (const [re, cat] of savingsRegexes) if (re.test(description)) return cat;
  return null;
}

/** True when a description looks like a card payment / transfer between my own accounts. */
export function looksLikeTransfer(description: string): boolean {
  return savingsRule(description) === null && transferRegexes.some((re) => re.test(description));
}

const noNegativeZero = (n: number) => (n === 0 ? 0 : n);

/** Round half to even, as numpy's rint. */
function rint(v: number): number {
  const f = Math.floor(v);
  const d = v - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/**
 * pandas/numpy `.round(2)`: rint(x * 100) / 100, ties to even, on the floating point product. The dashboard tables use
 * this (a Python DataFrame is rounded this way), so matching it keeps every cent identical to the Python app.
 */
export function roundNumpy2(x: number): number {
  return Number.isFinite(x) ? noNegativeZero(rint(x * 100) / 100) : x;
}

/**
 * Python's built-in `round(x, d)`: the exact binary value rounded correctly, with exact ties (e.g. 0.125 at 2 digits)
 * going to even. Paycheck and roommate totals and every tool result use this.
 */
export function roundPy(x: number, d: number): number {
  if (!Number.isFinite(x)) return x;
  const exact = Math.abs(x).toFixed(Math.min(100, d + 25)); // toFixed expands the binary value exactly
  const dot = exact.indexOf(".");
  const tail = exact.slice(dot + 1 + d);
  if (/^50*$/.test(tail)) {
    // an exact tie: choose the even neighbour
    const kept = exact.slice(0, dot + 1 + d).replace(".", "");
    const down = BigInt(kept);
    const even = down % 2n === 0n ? down : down + 1n;
    const str = even.toString().padStart(d + 1, "0");
    const out = Number(`${str.slice(0, str.length - d)}${d ? "." + str.slice(str.length - d) : ""}`);
    return noNegativeZero(x < 0 ? -out : out);
  }
  return noNegativeZero(Number(x.toFixed(d)));
}

export const roundPy2 = (x: number): number => roundPy(x, 2);

/** Rounding for values shown in the app that have no Python counterpart. Same as the DataFrame rounding. */
export const round2 = roundNumpy2;

/**
 * numpy's pairwise summation (what `Series.sum()` / `DataFrame.sum()` use): blocks of 8 accumulators up to 128 items,
 * halves above that. It differs from a left-to-right sum in the last bits, which can flip a half-cent when rounding.
 */
export function sumPairwise(a: readonly number[], lo = 0, n = a.length - lo): number {
  if (n < 8) {
    let res = 0;
    for (let i = 0; i < n; i++) res += a[lo + i]!;
    return res;
  }
  if (n <= 128) {
    const r = [0, 1, 2, 3, 4, 5, 6, 7].map((j) => a[lo + j]!);
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let j = 0; j < 8; j++) r[j]! += a[lo + i + j]!;
    let res = r[0]! + r[1]! + (r[2]! + r[3]!) + (r[4]! + r[5]! + (r[6]! + r[7]!));
    for (; i < n; i++) res += a[lo + i]!;
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return sumPairwise(a, lo, n2) + sumPairwise(a, lo + n2, n - n2);
}

/** pandas' `groupby(...).sum()`: Kahan compensated summation, in row order. */
export function sumKahan(a: readonly number[]): number {
  let sum = 0;
  let comp = 0;
  for (const v of a) {
    const y = v - comp;
    const t = sum + y;
    comp = t - sum - y;
    sum = t;
  }
  return sum;
}
