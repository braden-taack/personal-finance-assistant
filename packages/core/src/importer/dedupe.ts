import { DEFAULT_CONFIG, type CoreConfig } from "../config/defaults";
import { daysBetween } from "../dates";
import { fetchTransactions } from "../repo";
import type { Storage } from "../storage/types";
import { sequenceRatio } from "./sequenceMatcher";

/** Lowercase, drop store/reference numbers and punctuation so 'WHOLE FOODS #999 NYC' ~ 'Whole Foods'. */
export function normDesc(s: string): string {
  const x = String(s).toLowerCase().replace(/[#*]?\d+/g, " ");
  return x.replace(/[^a-z ]/g, " ").split(/\s+/).filter(Boolean).join(" ");
}

/** Description similarity in [0, 1]: best of raw ratio, normalized ratio and token overlap. */
export function descriptionSimilarity(a: string, b: string): number {
  const raw = sequenceRatio(String(a).toLowerCase(), String(b).toLowerCase());
  const na = normDesc(a);
  const nb = normDesc(b);
  if (!na || !nb) return raw;
  const norm = sequenceRatio(na, nb);
  const ta = new Set(na.split(" "));
  const tb = new Set(nb.split(" "));
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  const overlap = common / Math.min(ta.size, tb.size); // one description may just be a longer version
  return Math.max(raw, norm, 0.9 * overlap);
}

/** Banks must match. A blank bank (legacy rows from before banks existed) matches any bank. */
const sameBank = (a: string | null | undefined, b: string | null | undefined) => !a || !b || a === b;

export interface DuplicateInput {
  date: string | null;
  bank?: string | null;
  description: string;
  amount: number;
}

export interface DuplicateHit {
  new_idx: number;
  match_source: "db" | "file";
  match: { ref: number; date: string; description: string; amount: number; bank: string | null };
  score: number;
  /** Same date, amount and description. Everything else is a fuzzy match the user must review. */
  exact: boolean;
  days_apart: number;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Compare each new row to existing DB rows and to earlier rows in the same file. A pair is a *probable* duplicate when
 * the bank is the same, amounts match exactly, dates are within dupDateWindowDays, and descriptions are similar
 * (>= dupDescSimilarity). Rows without a date are skipped.
 */
export async function findDuplicates(
  s: Storage, rows: readonly DuplicateInput[], cfg: Pick<CoreConfig, "dupDateWindowDays" | "dupDescSimilarity"> = DEFAULT_CONFIG,
): Promise<DuplicateHit[]> {
  const existing = await fetchTransactions(s); // newest first: on equal scores the first candidate wins
  const hits: DuplicateHit[] = [];
  type Candidate = { src: "db" | "file"; ref: number; date: string; description: string; amount: number; bank: string | null };

  rows.forEach((row, i) => {
    if (!row.date) return;
    const date = row.date;
    const bank = row.bank ?? null;
    const near = (amount: number, d: string) => Math.abs(amount - row.amount) < 0.005 && Math.abs(daysBetween(d, date)) <= cfg.dupDateWindowDays;
    const candidates: Candidate[] = [];
    for (const e of existing) {
      if (near(e.amount, e.date) && sameBank(bank, e.bank)) candidates.push({ src: "db", ref: e.id, date: e.date, description: e.description, amount: e.amount, bank: e.bank });
    }
    for (let j = 0; j < i; j++) {
      const e = rows[j]!;
      if (e.date && near(e.amount, e.date) && sameBank(bank, e.bank)) candidates.push({ src: "file", ref: j, date: e.date, description: e.description, amount: e.amount, bank: e.bank ?? null });
    }
    let best: DuplicateHit | null = null;
    for (const c of candidates) {
      const sc = descriptionSimilarity(row.description, c.description);
      if (sc >= cfg.dupDescSimilarity && (best === null || sc > best.score)) {
        best = {
          new_idx: i, match_source: c.src,
          match: { ref: c.ref, date: c.date, description: c.description, amount: c.amount, bank: c.bank },
          score: round3(sc), exact: sc === 1 && c.date === date, days_apart: Math.abs(daysBetween(c.date, date)),
        };
      }
    }
    if (best) hits.push(best);
  });
  return hits;
}
