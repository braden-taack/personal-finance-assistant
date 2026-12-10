/** Transactions and shared expenses (db.py "transactions" and "shared expenses" sections). */
import { SHARED_SPLIT } from "../config/defaults";
import { todayIso } from "../db/migrations";
import { monthOf } from "../dates";
import type { SqlValue, Storage } from "../storage/types";
import type { ExpenseRow, NewTransaction, Transaction } from "./types";

const flag = (v: number | boolean | undefined): number => (v ? 1 : 0);

export async function insertTransactions(s: Storage, rows: Iterable<NewTransaction>, batch: string): Promise<number> {
  let n = 0;
  await s.transaction(async (tx) => {
    for (const r of rows) {
      await tx.run(
        `INSERT INTO transactions
           (date, bank, description, amount, kind, account, category, cat_source,
            cat_confidence, needs_review, import_batch, shared, shared_settled, shared_settled_date, shared_amount, external_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          r.date, r.bank ?? null, r.description, Number(r.amount), r.kind ?? "expense", r.account ?? "",
          r.category ?? null, r.cat_source ?? null, r.cat_confidence ?? null, flag(r.needs_review), batch,
          flag(r.shared), flag(r.shared_settled), r.shared_settled_date ?? null, r.shared_amount ?? null, r.external_id ?? null,
        ],
      );
      n++;
    }
  });
  return n;
}

/** All transactions, newest first, optionally within [start, end] (inclusive ISO dates). */
export async function fetchTransactions(s: Storage, range: { start?: string; end?: string } = {}): Promise<Transaction[]> {
  let q = "SELECT * FROM transactions WHERE 1=1";
  const params: SqlValue[] = [];
  if (range.start) {
    q += " AND date>=?";
    params.push(range.start);
  }
  if (range.end) {
    q += " AND date<=?";
    params.push(range.end);
  }
  q += " ORDER BY date DESC, id DESC";
  return s.all<Transaction & Record<string, SqlValue>>(q, params);
}

/** The part of a row that is split with the roommate: 0 if not shared, else shared_amount (default: all). */
export function sharedPortion(t: Pick<Transaction, "amount" | "shared" | "shared_amount">): number {
  if (t.shared !== 1) return 0;
  return t.shared_amount ?? t.amount;
}

/** The part of each transaction that is mine: SHARED_SPLIT of shared rows, all of the rest. */
export function effectiveAmount(t: Pick<Transaction, "amount" | "shared" | "shared_amount">): number {
  return t.amount - sharedPortion(t) * (1 - SHARED_SPLIT);
}

/** What the roommate owes for a row: the non-mine part of shared rows, 0 otherwise. */
export const roommateAmount = (t: Pick<Transaction, "amount" | "shared" | "shared_amount">): number =>
  sharedPortion(t) * (1 - SHARED_SPLIT);

/** Expense rows with `effective` (share-adjusted) and `month`. Legacy rows imported as kind='income' are excluded. */
export async function fetchExpenses(s: Storage, range: { start?: string; end?: string } = {}): Promise<ExpenseRow[]> {
  return (await fetchTransactions(s, range))
    .filter((t) => t.kind === "expense")
    .map((t) => ({ ...t, effective: effectiveAmount(t), month: monthOf(t.date) }));
}

export async function transactionMonths(s: Storage): Promise<string[]> {
  return (await s.all<{ m: string }>("SELECT DISTINCT substr(date, 1, 7) AS m FROM transactions WHERE kind='expense' ORDER BY 1 DESC")).map((r) => r.m);
}

/** Training/example data: manual and imported labels only (never the model's own guesses). */
export const fetchLabeled = (s: Storage) =>
  s.all<{ description: string; category: string }>(
    `SELECT description, category FROM transactions
     WHERE category IS NOT NULL AND needs_review=0 AND kind='expense' AND cat_source IN ('manual','import')`,
  );

export const fetchReviewQueue = (s: Storage) =>
  s.all<Transaction & Record<string, SqlValue>>("SELECT * FROM transactions WHERE needs_review=1 ORDER BY date DESC");

export const setCategory = (s: Storage, id: number, category: string, source = "manual", confidence: number | null = 1.0) =>
  s.run("UPDATE transactions SET category=?, cat_source=?, cat_confidence=?, needs_review=0 WHERE id=?", [category, source, confidence, id]);

export const setDate = (s: Storage, id: number, isoDate: string) => s.run("UPDATE transactions SET date=? WHERE id=?", [isoDate, id]);

export const deleteTransaction = (s: Storage, id: number) => s.run("DELETE FROM transactions WHERE id=?", [id]);

export async function deleteTransactions(s: Storage, ids: Iterable<number>): Promise<number> {
  const list = [...ids].map(Number);
  await s.transaction(async (tx) => {
    for (const id of list) await tx.run("DELETE FROM transactions WHERE id=?", [id]);
  });
  return list.length;
}

export const EDITABLE_FIELDS = [
  "date", "bank", "description", "amount", "kind", "category", "shared", "shared_amount", "shared_settled",
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
export type TransactionChanges = Partial<Record<EditableField, SqlValue | boolean | undefined>>;

/**
 * Apply `changes` to every row in `ids`; returns rows touched. A category change is a manual label (so it trains the
 * model and leaves the review queue). Un-sharing clears the settlement, and only shared rows can be settled.
 */
export async function updateTransactions(s: Storage, ids: Iterable<number>, changes: TransactionChanges, today = todayIso()): Promise<number> {
  const unknown = Object.keys(changes).filter((k) => !(EDITABLE_FIELDS as readonly string[]).includes(k));
  if (unknown.length) throw new Error(`Not editable: ${JSON.stringify(unknown.sort())}`);
  const idList = [...ids].map(Number);
  const plain: Record<string, SqlValue> = {};
  for (const [k, v] of Object.entries(changes)) {
    if (k === "category" || k === "shared" || k === "shared_settled") continue;
    plain[k] = v === undefined ? null : typeof v === "boolean" ? Number(v) : v;
  }
  if ("amount" in plain) plain.amount = Number(plain.amount);
  if (plain.shared_amount !== undefined && plain.shared_amount !== null) plain.shared_amount = Number(plain.shared_amount);
  const sets = Object.keys(plain).map((k) => `${k}=?`);
  const vals: SqlValue[] = Object.values(plain);
  if ("category" in changes) {
    const cat = (changes.category as string | null | undefined) || null;
    sets.push("category=?", "cat_source=?", "cat_confidence=?", "needs_review=0");
    vals.push(cat, cat ? "manual" : null, cat ? 1.0 : null);
  }
  await s.transaction(async (tx) => {
    for (const id of idList) {
      if (sets.length) await tx.run(`UPDATE transactions SET ${sets.join(", ")} WHERE id=?`, [...vals, id]);
      if ("shared" in changes) {
        if (changes.shared) await tx.run("UPDATE transactions SET shared=1 WHERE id=?", [id]);
        else await tx.run("UPDATE transactions SET shared=0, shared_amount=NULL, shared_settled=0, shared_settled_date=NULL WHERE id=?", [id]);
      }
      if ("shared_settled" in changes) {
        if (changes.shared_settled) {
          await tx.run("UPDATE transactions SET shared_settled=1, shared_settled_date=COALESCE(shared_settled_date, ?) WHERE id=? AND shared=1", [today, id]);
        } else {
          await tx.run("UPDATE transactions SET shared_settled=0, shared_settled_date=NULL WHERE id=?", [id]);
        }
      }
    }
  });
  return idList.length;
}

// ---------- shared expenses ----------
/** Mark rows shared / not shared. Un-sharing a row also clears its settlement. */
export async function setShared(s: Storage, ids: Iterable<number>, shared: boolean): Promise<void> {
  await s.transaction(async (tx) => {
    for (const id of [...ids].map(Number)) {
      if (shared) await tx.run("UPDATE transactions SET shared=1 WHERE id=?", [id]);
      else await tx.run("UPDATE transactions SET shared=0, shared_amount=NULL, shared_settled=0, shared_settled_date=NULL WHERE id=?", [id]);
    }
  });
}

/** Mark shared rows settled (stamped with `on`, default today) or unsettled. Non-shared rows are ignored. */
export async function setSettled(s: Storage, ids: Iterable<number>, settled = true, on: string = todayIso()): Promise<number> {
  let n = 0;
  await s.transaction(async (tx) => {
    for (const id of [...ids].map(Number)) {
      const r = await tx.run("UPDATE transactions SET shared_settled=?, shared_settled_date=? WHERE id=? AND shared=1", [settled ? 1 : 0, settled ? on : null, id]);
      n += r.changes;
    }
  });
  return n;
}
