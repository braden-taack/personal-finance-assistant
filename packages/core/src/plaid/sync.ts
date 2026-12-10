/**
 * Plaid as just another transaction source: rows are mapped to the same shape the CSV import produces, de-duplicated by the
 * bank's own transaction id (`external_id`), then categorized and reviewed by the normal pipeline.
 */
import { BANK_FILENAME_HINTS } from "../config/defaults";
import { categorizeRows } from "../categorize/pipeline";
import type { Categorizer } from "../categorize/classifier";
import type { CoreConfig } from "../config/defaults";
import { findDuplicates } from "../importer";
import type { LlmClient } from "../llm/client";
import { getBanks, getSetting, insertTransactions, setSetting, type NewTransaction } from "../repo";
import type { SecretStore } from "../secrets";
import type { Storage } from "../storage/types";
import { PlaidError, type PlaidAccount as WireAccount, type PlaidClient, type PlaidTransaction, type SyncPage } from "./client";

export interface LinkedAccount {
  id: string;
  name: string;
  mask: string | null;
  /** The app's bank name for rows from this account (FIDELITY, C1...), or null until chosen. */
  bank: string | null;
}
export interface PlaidItem {
  itemId: string;
  institution: string;
  cursor: string | null;
  accounts: LinkedAccount[];
  connectedAt: string;
  lastSync: string | null;
}

const ITEMS_KEY = "plaid_items";
export const tokenSecretName = (itemId: string) => `plaid_token_${itemId}`;

export async function loadItems(s: Storage): Promise<PlaidItem[]> {
  try {
    return JSON.parse((await getSetting(s, ITEMS_KEY)) ?? "[]") as PlaidItem[];
  } catch {
    return [];
  }
}
export const saveItems = (s: Storage, items: PlaidItem[]) => setSetting(s, ITEMS_KEY, JSON.stringify(items));

/** Which of the app's banks an institution/account name looks like, using the same hints as the CSV importer. */
export async function guessBank(s: Storage, text: string): Promise<string | null> {
  const t = text.toLowerCase();
  for (const bank of await getBanks(s)) {
    for (const hint of BANK_FILENAME_HINTS[bank] ?? [bank.toLowerCase()]) if (t.includes(hint)) return bank;
  }
  return null;
}

export async function toLinkedAccounts(s: Storage, institution: string, accounts: readonly WireAccount[], keep: readonly LinkedAccount[] = []): Promise<LinkedAccount[]> {
  const out: LinkedAccount[] = [];
  for (const a of accounts) {
    const prior = keep.find((k) => k.id === a.account_id);
    out.push({ id: a.account_id, name: a.official_name || a.name, mask: a.mask ?? null, bank: prior ? prior.bank : await guessBank(s, `${institution} ${a.name}`) });
  }
  return out;
}

export interface SyncSummary {
  institution: string;
  added: number;
  modified: number;
  removed: number;
  /** Already present (same bank transaction id), or an exact match of a row imported from a CSV. */
  skippedDuplicates: number;
  /** Not imported: still pending at the bank (it will arrive once posted) or in a currency other than USD. */
  skippedPendingOrForeign: number;
  needsReview: number;
}

export interface SyncDeps {
  s: Storage;
  secrets: SecretStore;
  client: PlaidClient;
  today: () => string;
  ml?: Categorizer;
  llm?: LlmClient;
  cfg?: CoreConfig;
  useLlm?: boolean;
}

/** Read every page since the stored cursor. Plaid asks callers to restart when data changes mid-pagination. */
async function fetchAll(client: PlaidClient, accessToken: string, from: string | null) {
  for (let attempt = 0; ; attempt++) {
    const out = { added: [] as PlaidTransaction[], modified: [] as PlaidTransaction[], removed: [] as string[], accounts: [] as WireAccount[], cursor: from };
    try {
      let cursor = from;
      for (;;) {
        const page: SyncPage = await client.transactionsSync(accessToken, cursor);
        out.added.push(...page.added);
        out.modified.push(...page.modified);
        out.removed.push(...page.removed.map((r) => r.transaction_id));
        if (page.accounts?.length) out.accounts = page.accounts;
        cursor = page.next_cursor;
        if (!page.has_more) break;
      }
      out.cursor = cursor;
      return out;
    } catch (e) {
      if (e instanceof PlaidError && e.code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < 2) continue;
      throw e;
    }
  }
}

const usable = (t: PlaidTransaction) => !t.pending && (t.iso_currency_code === null || t.iso_currency_code === "USD");
const describe = (t: PlaidTransaction) => (t.original_description || t.name || t.merchant_name || "").trim();

/**
 * Pull new, changed and removed transactions for one item. The cursor is saved last, and every step is safe to repeat
 * (inserts skip ids already stored, updates and deletes are idempotent), so a failure part-way just means the next sync
 * does the rest.
 */
export async function syncItem(d: SyncDeps, item: PlaidItem): Promise<{ item: PlaidItem; summary: SyncSummary }> {
  const token = await d.secrets.get(tokenSecretName(item.itemId));
  if (!token) throw new Error(`The connection to ${item.institution} has no saved access token. Disconnect it and connect again.`);
  const got = await fetchAll(d.client, token, item.cursor);
  const accounts = got.accounts.length ? await toLinkedAccounts(d.s, item.institution, got.accounts, item.accounts) : item.accounts;
  const bankOf = (accountId: string) => accounts.find((a) => a.id === accountId)?.bank ?? null;
  const summary: SyncSummary = { institution: item.institution, added: 0, modified: 0, removed: 0, skippedDuplicates: 0, skippedPendingOrForeign: 0, needsReview: 0 };

  summary.skippedPendingOrForeign = got.added.filter((t) => !usable(t)).length;
  const posted = got.added.filter(usable);
  const have = new Set<string>();
  for (let i = 0; i < posted.length; i += 400) {
    const ids = posted.slice(i, i + 400).map((t) => t.transaction_id);
    for (const r of await d.s.all<{ external_id: string }>(`SELECT external_id FROM transactions WHERE external_id IN (${ids.map(() => "?").join(",")})`, ids)) have.add(r.external_id);
  }
  const fresh = posted.filter((t) => !have.has(t.transaction_id));
  summary.skippedDuplicates += posted.length - fresh.length;

  const candidates = fresh.map((t) => ({ t, date: t.date, bank: bankOf(t.account_id), description: describe(t), amount: t.amount }));
  const hits = new Map((await findDuplicates(d.s, candidates, d.cfg)).filter((h) => h.match_source === "db").map((h) => [h.new_idx, h]));
  const keep = candidates.filter((_, i) => !hits.get(i)?.exact); // an exact match of a CSV row is the same transaction
  summary.skippedDuplicates += candidates.length - keep.length;
  const fuzzy = new Set(keep.filter((c) => hits.has(candidates.indexOf(c))).map((c) => c.t.transaction_id)); // similar but not identical: a person decides

  if (keep.length) {
    const { rows } = await categorizeRows(d.s, keep.map((c) => ({ description: c.description, amount: c.amount })), { useLlm: d.useLlm, cfg: d.cfg, ml: d.ml, llm: d.llm });
    const toInsert: NewTransaction[] = rows.map((o, i) => {
      const c = keep[i]!;
      const review = o.needs_review || fuzzy.has(c.t.transaction_id) ? 1 : 0;
      return { date: c.date, bank: c.bank, description: c.description, amount: c.amount, category: o.category, cat_source: o.cat_source, cat_confidence: o.cat_confidence, needs_review: review, external_id: c.t.transaction_id };
    });
    summary.added = await insertTransactions(d.s, toInsert, `plaid-${d.today()}`);
    summary.needsReview = toInsert.filter((r) => r.needs_review).length;
  }

  // changes to rows we already hold: refresh what the bank owns (date, amount, text); never touch category or sharing
  for (const t of got.modified.filter(usable)) {
    const r = await d.s.run("UPDATE transactions SET date=?, amount=?, description=? WHERE external_id=?", [t.date, t.amount, describe(t), t.transaction_id]);
    summary.modified += r.changes;
  }
  for (const id of got.removed) summary.removed += (await d.s.run("DELETE FROM transactions WHERE external_id=?", [id])).changes;

  const next: PlaidItem = { ...item, accounts, cursor: got.cursor, lastSync: d.today() };
  return { item: next, summary };
}
