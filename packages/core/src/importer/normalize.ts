import { todayIso } from "../db/migrations";
import { getBanks, getCategories } from "../repo";
import type { Storage } from "../storage/types";
import { looksLikeTransfer, savingsRule } from "../text";
import { parseFlexibleDate } from "./dates";
import { TRUTHY, type Mapping } from "./mapping";

export interface NormalizedRow {
  /** ISO date, or null when blank/unreadable (date_missing = 1). */
  date: string | null;
  date_missing: number;
  date_raw: string;
  bank: string;
  /** 1 when the file's Bank column held an unknown or blank bank and the confirmed bank was used instead. */
  bank_invalid: number;
  description: string;
  amount: number;
  kind: "expense";
  shared: number;
  shared_settled: number;
  shared_settled_date: string | null;
  /** Matched (case-insensitively) to a known category, else null. */
  category: string | null;
  /** The file's own category text, kept for display. */
  category_raw: string;
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** "$1,200.00" -> 1200, "(5.00)" -> -5, "" or text -> NaN. */
export function parseMoney(raw: string | undefined): number {
  let t = (raw ?? "").replace(/[$,\s]/g, "");
  t = t.replace(/^\((.*)\)$/, "-$1");
  return NUMBER.test(t) ? Number(t) : Number.NaN;
}

/**
 * Clean rows from a parsed CSV. Convention: expenses are positive, refunds negative. With a single amount column, pass
 * chargesNegative when the bank exports spending as negative numbers. With debit/credit columns, amount = debit - credit.
 *
 * `bank` applies to every row unless the file has a mapped Bank column; per-row values are validated against the banks
 * table and invalid/blank ones fall back to `bank` (bank_invalid = 1). Rows with a blank or unreadable date are kept
 * with date = null. An optional Shared column marks rows split 50/50 with the roommate, and an optional Settled column
 * marks shared rows already paid back (settled on `today`). Unknown category text becomes null (kept in category_raw)
 * so the cascade categorizes the row.
 */
export async function normalize(
  s: Storage,
  rows: readonly Record<string, string>[],
  mapping: Mapping,
  bank: string,
  chargesNegative = false,
  today = todayIso(),
): Promise<NormalizedRow[]> {
  if (!mapping.date || !mapping.description) throw new Error("Mapping needs a date and a description column.");
  if (!mapping.amount && !(mapping.debit && mapping.credit)) throw new Error("Mapping needs an amount column, or debit and credit columns.");
  const banks = await getBanks(s);
  const lookup = new Map((await getCategories(s)).map((c) => [c.toLowerCase(), c]));
  const col = (r: Record<string, string>, name: string | null | undefined) => (name ? (r[name] ?? "").toString() : "");
  const out: NormalizedRow[] = [];

  for (const r of rows) {
    const description = col(r, mapping.description).trim();
    let amount: number;
    if (mapping.amount) {
      amount = parseMoney(r[mapping.amount]);
      if (chargesNegative) amount = -amount;
    } else {
      const debit = parseMoney(r[mapping.debit!]);
      const credit = parseMoney(r[mapping.credit!]);
      amount = Number.isNaN(debit) && Number.isNaN(credit) ? Number.NaN : (Number.isNaN(debit) ? 0 : debit) - (Number.isNaN(credit) ? 0 : credit);
    }
    if (Number.isNaN(amount) || description === "") continue;

    const dateRaw = col(r, mapping.date).trim();
    const date = parseFlexibleDate(dateRaw);

    let rowBank = bank;
    let bankInvalid = 0;
    if (mapping.bank && mapping.bank in r) {
      const v = col(r, mapping.bank).trim().toUpperCase();
      if (banks.includes(v)) rowBank = v;
      else bankInvalid = 1;
    }

    const shared = mapping.shared && mapping.shared in r && TRUTHY.includes(col(r, mapping.shared).trim().toLowerCase()) ? 1 : 0;
    const settled = shared === 1 && !!mapping.settled && mapping.settled in r && TRUTHY.includes(col(r, mapping.settled).trim().toLowerCase());

    let category: string | null = null;
    let categoryRaw = "";
    if (mapping.category && mapping.category in r) {
      categoryRaw = col(r, mapping.category).trim();
      category = lookup.get(categoryRaw.toLowerCase()) ?? null;
    }

    out.push({
      date, date_missing: date ? 0 : 1, date_raw: dateRaw, bank: rowBank, bank_invalid: bankInvalid, description,
      amount: amount === 0 ? 0 : amount, kind: "expense", shared, shared_settled: settled ? 1 : 0,
      shared_settled_date: settled ? today : null, category, category_raw: categoryRaw,
    });
  }
  return out;
}

/** Indices of rows that look like card payments / transfers between my own accounts. */
export function flagTransfers(rows: readonly Pick<NormalizedRow, "description">[]): number[] {
  const hits: number[] = [];
  rows.forEach((r, i) => {
    if (looksLikeTransfer(r.description)) hits.push(i);
  });
  return hits;
}

export { savingsRule };
