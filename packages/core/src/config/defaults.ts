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
