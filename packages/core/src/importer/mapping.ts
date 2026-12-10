import { BANK_FILENAME_HINTS } from "../config/defaults";
import { getBank, getBanks } from "../repo";
import type { Storage } from "../storage/types";

/** Our fields, and the CSV column that feeds each (null = none). `amount` is one signed column; `debit` + `credit` is the two-column layout. */
export const FIELDS = ["date", "description", "amount", "debit", "credit", "category", "bank", "shared", "settled"] as const;
export type Field = (typeof FIELDS)[number];
export type Mapping = Partial<Record<Field, string | null>>;

export const TRUTHY = ["1", "1.0", "true", "yes", "y", "x"];

/** Best-guess mapping from CSV headers to our fields. */
export function guessMapping(columns: readonly string[]): Record<Field, string | null> {
  const lower = new Map<string, string>();
  for (const c of columns) lower.set(c.toLowerCase().trim(), c); // later duplicates win, first position kept (like a dict)
  const pick = (...names: string[]) => {
    for (const n of names) for (const [k, orig] of lower) if (k.includes(n)) return orig;
    return null;
  };
  const m = {
    date: pick("transaction date", "trans. date", "date", "posted"),
    description: pick("description", "merchant", "payee", "memo", "name", "details"),
    amount: pick("amount", "value"),
    debit: pick("debit"),
    credit: pick("credit"),
    category: pick("category"),
    bank: pick("bank"),
    shared: pick("shared"),
    settled: pick("settled"),
  };
  if (m.amount && m.debit && m.credit) m.debit = m.credit = null; // prefer the single signed column when both exist
  return m;
}

/** True when every column a bank's saved mapping names exists in this file. */
export function savedMappingFits(mapping: Mapping, columns: readonly string[]): boolean {
  const used = Object.values(mapping).filter((v): v is string => !!v);
  return used.length > 0 && used.every((v) => columns.includes(v));
}

/** Pre-select a bank: Bank column -> filename -> the one bank whose saved mapping fits. Returns [bank, why]. */
export async function guessBank(
  s: Storage, filename: string, columns: readonly string[], rows: readonly Record<string, string>[], mapping: Mapping,
): Promise<[string | null, string]> {
  const banks = await getBanks(s);
  const col = mapping.bank;
  if (col && columns.includes(col)) {
    const counts = new Map<string, number>();
    for (const r of rows) {
      const v = (r[col] ?? "").trim().toUpperCase();
      if (banks.includes(v)) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    if (counts.size) {
      // most common value; ties go to the alphabetically first, as pandas' mode() does
      const [best] = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]!;
      return [best, `most common value in the '${col}' column`];
    }
  }
  const name = (filename || "").toLowerCase();
  for (const bank of banks) {
    for (const hint of BANK_FILENAME_HINTS[bank] ?? [bank.toLowerCase()]) {
      const esc = hint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(name)) return [bank, "filename"];
    }
  }
  const fits: string[] = [];
  for (const b of banks) if (savedMappingFits((await getBank(s, b))?.mapping ?? {}, columns)) fits.push(b);
  if (fits.length === 1) return [fits[0]!, "column headers match its saved mapping"];
  return [null, "could not tell — please choose"];
}
