/** Seed data and constants ported from config.py. Values must match the Python app exactly. */

export interface BankSeed {
  name: string;
  chargesNegative: 0 | 1;
  mapping: Record<string, string | null>;
}

export const DEFAULT_BANKS: readonly BankSeed[] = [
  { name: "FIDELITY", chargesNegative: 1, mapping: { date: "Date", description: "Name", amount: "Amount" } },
  {
    name: "C1",
    chargesNegative: 0,
    mapping: { date: "Transaction Date", description: "Description", debit: "Debit", credit: "Credit", category: null },
  },
  { name: "AMEX", chargesNegative: 0, mapping: { date: "Date", description: "Description", amount: "Amount" } },
  { name: "DISCOVER", chargesNegative: 0, mapping: { date: "Trans. Date", description: "Description", amount: "Amount" } },
];

/** Filename fragments used to pre-select the bank on import. */
export const BANK_FILENAME_HINTS: Record<string, readonly string[]> = {
  FIDELITY: ["fidelity"],
  C1: ["capital one", "capitalone", "capital_one", "c1"],
  AMEX: ["amex", "american express", "american_express"],
  DISCOVER: ["discover"],
};

/** The 22 budget categories, in sheet order. */
export const DEFAULT_CATEGORIES: readonly string[] = [
  "Rent", "Utilities", "Groceries", "Fast Food", "Restaurants", "Bars", "Gym", "Car Insurance",
  "Health Insurance", "Dental Insurance", "Renters Insurance", "Student Loans", "Gas", "Phone",
  "Internet", "Car Payment", "Travel", "Golf", "Superlatives", "Laundry", "Investing", "Savings",
];

/** Roth IRA isn't seeded; it is added (and flagged) when budgets that use it are loaded. */
export const SAVINGS_CATEGORIES: readonly string[] = ["Investing", "Savings", "Roth IRA"];

/** Seed budget for the current month (categories not listed are 0). Total = 5299.13. */
export const DEFAULT_BUDGET: Readonly<Record<string, number>> = {
  Rent: 1675, Utilities: 45, Groceries: 250, "Fast Food": 50, Restaurants: 300, Bars: 100,
  Gym: 250, "Car Insurance": 100, "Health Insurance": 25, "Dental Insurance": 75,
  "Renters Insurance": 9.13, Internet: 75, "Car Payment": 625, Travel: 400, Golf: 100,
  Superlatives: 200, Laundry: 20, Investing: 1000,
};

export const PAYCHECK_PERIODS = ["mid", "end", "commission"] as const;
export type PaycheckPeriod = (typeof PAYCHECK_PERIODS)[number];

export const INCOME_CATEGORY = "Income";
export const COMMISSION_SUBCATEGORY = "Commission";
export const EMPLOYER_CATEGORY = "Employer";
export const RETIREMENT_SUBCATEGORY = "401K";
export const EMPLOYER_MATCH_SUBCATEGORY = "401K Match";
export const TAX_CATEGORIES: readonly string[] = ["FED Taxes", "State Taxes", "Local"];

/** [category, subcategory, amount]. Take-home = 4614.17 - 2278.96 = 2335.21. */
export const DEFAULT_PAYCHECK: readonly (readonly [string, string, number])[] = [
  ["Income", "Salary", 4614.17],
  ["Income", COMMISSION_SUBCATEGORY, 0.0],
  ["FED Taxes", "Withholding", 468.37],
  ["FED Taxes", "Social Security", 243.46],
  ["FED Taxes", "Medicare", 56.94],
  ["State Taxes", "SITW", 188.24],
  ["State Taxes", "NYPFL", 0.0],
  ["State Taxes", "NY Disability", 0.0],
  ["Local", "Withholding", 126.35],
  ["Other", "UHC HDHP", 23.85],
  ["Other", "HSA", 160.42],
  ["Other", "Commuter", 34.8],
  ["Other", "UHC Dental", 7.55],
  ["Other", "401K", 968.98],
  // Assumption: the employer matches the employee 401K contribution 1:1.
  ["Employer", "401K Match", 968.98],
];

/** Shared expenses with the roommate: always 50/50. This is *my* share of a shared transaction. */
export const SHARED_SPLIT = 0.5;

/** Card payments / transfers between my own accounts double-count against card purchases. Case-insensitive. */
export const TRANSFER_PATTERNS: readonly string[] = [
  String.raw`payment\s*-?\s*thank\s*you`, String.raw`autopay`, String.raw`auto\s*pay`, String.raw`transfer\s+from`,
  String.raw`transfer\s+to`, String.raw`online\s+payment`, String.raw`mobile\s+payment`,
  String.raw`credit\s+card\s+payment`, String.raw`e-?payment`, String.raw`\bach\s+pmt\b`, String.raw`directpay`,
  String.raw`payment\s+received`,
];
/** Legitimate moves that map straight to a savings category (checked before TRANSFER_PATTERNS). */
export const SAVINGS_TRANSFER_RULES: Readonly<Record<string, string>> = {
  [String.raw`investing\s+transfer`]: "Investing",
  [String.raw`savings\s+transfer`]: "Savings",
};

/**
 * Tunables from config.py. Core has no environment access, so the server/app builds one of these (from env vars or
 * settings) and passes it to the functions that need it.
 */
export interface CoreConfig {
  llmBaseUrl: string;
  llmModel: string;
  llmParallel: number;
  llmTimeoutMs: number;
  llmMaxTokens: number;
  agentMaxTokens: number;
  agentMaxSteps: number;
  agentTimeoutMs: number;
  /** ML confidence at or above this is auto-accepted; below it the LLM is asked. */
  mlThreshold: number;
  /** Above 1 the LLM never auto-accepts: its answer pre-fills the review queue instead. */
  llmThreshold: number;
  dupDateWindowDays: number;
  dupDescSimilarity: number;
  minTrainRows: number;
}

export const DEFAULT_CONFIG: CoreConfig = {
  llmBaseUrl: "http://localhost:1234/v1",
  llmModel: "nvidia/nemotron-3-nano-4b",
  llmParallel: 4,
  llmTimeoutMs: 60_000,
  llmMaxTokens: 1024,
  agentMaxTokens: 4096,
  agentMaxSteps: 10,
  agentTimeoutMs: 180_000,
  mlThreshold: 0.9,
  llmThreshold: 1.01,
  dupDateWindowDays: 5,
  dupDescSimilarity: 0.6,
  minTrainRows: 20,
};
