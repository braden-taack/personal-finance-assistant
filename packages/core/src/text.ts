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

/** Round to cents on the decimal representation (avoids 1.005 -> 1.00 float surprises). Half rounds away from zero. */
export function round2(n: number): number {
  if (!Number.isFinite(n)) return n;
  const r = Math.sign(n) * Number(`${Math.round(Number(`${Math.abs(n)}e2`))}e-2`);
  return r === 0 ? 0 : r; // no negative zero
}
