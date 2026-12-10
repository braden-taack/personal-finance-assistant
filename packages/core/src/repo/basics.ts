/** categories, settings and banks (db.py "categories", "settings", "banks" sections). */
import type { Storage } from "../storage/types";
import type { Bank, CategoryRow, Kind } from "./types";

// ---------- categories ----------
export async function getCategories(
  s: Storage,
  opts: { kind?: Kind | null; activeOnly?: boolean } = {},
): Promise<string[]> {
  const { kind = "expense", activeOnly = true } = opts;
  let q = "SELECT name FROM categories WHERE 1=1";
  const params: string[] = [];
  if (activeOnly) q += " AND active=1";
  if (kind) {
    q += " AND kind=?";
    params.push(kind);
  }
  q += " ORDER BY sort_order, name";
  return (await s.all<{ name: string }>(q, params)).map((r) => r.name);
}

export const categoryTable = (s: Storage) =>
  s.all<CategoryRow & Record<string, string | number | null>>(
    "SELECT name, kind, active, is_savings FROM categories ORDER BY sort_order, name",
  );

export async function savingsCategories(s: Storage): Promise<string[]> {
  return (await s.all<{ name: string }>("SELECT name FROM categories WHERE is_savings=1 ORDER BY sort_order")).map((r) => r.name);
}

export async function addCategory(s: Storage, name: string, kind: Kind = "expense", isSavings = false): Promise<void> {
  const next = (await s.get<{ n: number }>("SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM categories WHERE sort_order < 1000"))!.n;
  await s.run(
    "INSERT INTO categories(name, kind, active, is_savings, sort_order) VALUES(?,?,1,?,?) " +
      "ON CONFLICT(name) DO UPDATE SET active=1, kind=excluded.kind",
    [name.trim(), kind, isSavings ? 1 : 0, next],
  );
}

export const setCategorySavings = (s: Storage, name: string, isSavings: boolean) =>
  s.run("UPDATE categories SET is_savings=? WHERE name=?", [isSavings ? 1 : 0, name]);

export const deactivateCategory = (s: Storage, name: string) => s.run("UPDATE categories SET active=0 WHERE name=?", [name]);

export async function renameCategory(s: Storage, from: string, to: string): Promise<void> {
  await s.transaction(async (tx) => {
    await tx.run("UPDATE categories SET name=? WHERE name=?", [to, from]);
    await tx.run("UPDATE transactions SET category=? WHERE category=?", [to, from]);
    await tx.run("UPDATE budgets SET category=? WHERE category=?", [to, from]);
  });
}

// ---------- settings ----------
export async function getSetting(s: Storage, key: string): Promise<string | null>;
export async function getSetting(s: Storage, key: string, fallback: string): Promise<string>;
export async function getSetting(s: Storage, key: string, fallback: string | null = null): Promise<string | null> {
  const r = await s.get<{ value: string | null }>("SELECT value FROM settings WHERE key=?", [key]);
  return r ? r.value : fallback;
}

export const setSetting = (s: Storage, key: string, value: string | number) =>
  s.run("INSERT INTO settings(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, String(value)]);

// ---------- banks ----------
export async function getBanks(s: Storage): Promise<string[]> {
  return (await s.all<{ name: string }>("SELECT name FROM banks ORDER BY sort_order, name")).map((r) => r.name);
}

export async function getBank(s: Storage, name: string): Promise<Bank | null> {
  const r = await s.get<{ name: string; mapping: string | null; charges_negative: number }>("SELECT * FROM banks WHERE name=?", [name]);
  if (!r) return null;
  return { name: r.name, mapping: JSON.parse(r.mapping || "{}"), charges_negative: !!r.charges_negative };
}

export async function saveBank(s: Storage, name: string, mapping: Record<string, string | null | undefined>, chargesNegative: boolean): Promise<void> {
  const clean = Object.fromEntries(Object.entries(mapping).filter(([, v]) => v));
  await s.run(
    "INSERT INTO banks(name, mapping, charges_negative) VALUES(?,?,?) " +
      "ON CONFLICT(name) DO UPDATE SET mapping=excluded.mapping, charges_negative=excluded.charges_negative",
    [name.trim().toUpperCase(), JSON.stringify(clean), chargesNegative ? 1 : 0],
  );
}
