/** Row shapes use the database column names (snake_case) so they map one-to-one to db.py's tables. */

export type Kind = "expense" | "income";

export interface Transaction {
  id: number;
  date: string; // yyyy-mm-dd
  description: string;
  amount: number; // positive = spent, negative = refund
  kind: Kind;
  account: string | null; // legacy
  category: string | null;
  cat_source: string | null; // 'ml' | 'llm' | 'manual' | 'import' | 'rule'
  cat_confidence: number | null;
  needs_review: number; // 0/1
  import_batch: string | null;
  created_at: string | null;
  bank: string | null;
  shared: number; // 0/1
  shared_settled: number; // 0/1
  shared_settled_date: string | null;
  shared_amount: number | null;
  /** The bank's own id for the transaction (Plaid), so a re-sync can't duplicate it. */
  external_id: string | null;
}

/** What `insertTransactions` accepts; omitted fields take the database defaults. */
export interface NewTransaction {
  date: string;
  description: string;
  amount: number;
  bank?: string | null;
  kind?: Kind;
  account?: string;
  category?: string | null;
  cat_source?: string | null;
  cat_confidence?: number | null;
  needs_review?: number | boolean;
  shared?: number | boolean;
  shared_settled?: number | boolean;
  shared_settled_date?: string | null;
  shared_amount?: number | null;
  external_id?: string | null;
}

/** An expense with the share-adjusted amount (`effective`) and its yyyy-mm. */
export interface ExpenseRow extends Transaction {
  effective: number;
  month: string;
}

export interface CategoryRow {
  name: string;
  kind: Kind;
  active: number;
  is_savings: number;
}

export interface Bank {
  name: string;
  mapping: Record<string, string | null>;
  charges_negative: boolean;
}

export interface BudgetRow {
  month: string;
  category: string;
  amount: number;
}

export type PaycheckPeriodName = "mid" | "end" | "commission";

export interface PaycheckLine {
  month: string;
  period: PaycheckPeriodName;
  category: string;
  subcategory: string;
  amount: number;
  sort_order: number;
}

export interface PaycheckTotals {
  gross: number;
  commission: number;
  taxes: number;
  other: number;
  retirement: number;
  employer_match: number;
  deductions: number;
  take_home: number;
}
