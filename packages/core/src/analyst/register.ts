/** Makes the analyst toolkit available to the assistant as read tools. */
import { ToolError, registerTool, todayFromEnv, type ToolEnv } from "../assistant/tools";
import { ANALYST_FUNCTIONS, type AnalystEnv } from "./toolkit";
import { CATALOG_FUNCTIONS } from "./catalogTools";
import { loadProfile } from "./profile";

const aenv = (env: ToolEnv): AnalystEnv => ({ s: env.s, today: () => todayFromEnv(env) });
const months = { type: "integer", description: "How many past months to look at." };
const DESC: Record<keyof typeof ANALYST_FUNCTIONS, [string, Record<string, unknown>]> = {
  savings_rate: ["Share of income saved: liquid savings and retirement contributions as a percent of take-home and of gross, over recent complete months.", { months }],
  cash_flow_forecast: ["Projected month-end cash: remaining paychecks minus remaining spending, from the budget and from this month's run-rate. Needs a cash balance in the planning inputs.", { startingBalance: { type: "number", description: "Override the cash balance." } }],
  recurring_detector: ["Repeating charges (weekly to annual) with typical amount, next expected date, annualized cost and price change.", { months, minOccurrences: { type: "integer" } }],
  subscription_audit: ["Subscriptions (fixed recurring charges) with monthly and annual cost, price increases and ones that may have ended.", { months }],
  anomaly_finder: ["Unusual amounts for their category, possible duplicate charges and large first-time merchants.", { months }],
  emergency_fund_target: ["Starter and full emergency fund targets from essential spending and household type, the gap, and months to fund at a monthly contribution.", { monthlyContribution: { type: "number" } }],
  runway: ["How many months the cash, emergency and savings balances would cover essential spending and all spending.", {}],
  debt_payoff_planner: ["Avalanche vs snowball payoff: payoff date, total interest and order, optionally with extra money per month.", { extraPerMonth: { type: "number" } }],
  utilization: ["Credit card utilization per card and overall, and what to pay down to reach 30% and 10%.", {}],
  match_gap: ["Employer 401(k) match: contribution percent needed for the full match, what is captured now and the money left on the table.", {}],
  contribution_room: ["Dollars left this year under the 401(k), IRA/Roth IRA and HSA limits, with catch-ups and the Roth income phase-out, and the monthly amount to max each.", {}],
  retirement_projection: ["Balance at retirement under return scenarios from current balance and contributions.", { returnsPct: { type: "array", items: { type: "number" } }, inflationPct: { type: "number" } }],
  net_worth: ["Assets minus debts from the entered balances.", {}],
  allocation_drift: ["Investment mix versus the target allocation and the dollars to rebalance.", {}],
  fee_drag: ["Yearly fund fees and their cost over time compared with a 0.05% baseline.", { years: { type: "integer" } }],
  goal_planner: ["Monthly amount needed for each goal (house, car, trip) to reach its target by its date.", {}],
  sinking_funds: ["Monthly set-aside and balance target for yearly or irregular expenses.", {}],
  paycheck_analyzer: ["Effective tax rate, deductions as a share of gross, take-home rate and a Social Security / Medicare withholding check from the paychecks table.", { month: { type: "string", description: "yyyy-mm (default current month)" } }],
  planning_waterfall: ["Where this month's surplus (take-home minus budget) goes through the owner's order of operations: starter fund, 401(k) match, high-interest debt, full fund, Roth/HSA, more 401(k), taxable investing.", {}],
};

for (const [name, fn] of Object.entries(ANALYST_FUNCTIONS)) {
  const [description, props] = DESC[name as keyof typeof DESC];
  registerTool(name, description, props, {}, async (_c, a, env) => {
    try {
      return await (fn as (e: AnalystEnv, a: Record<string, unknown>) => Promise<unknown>)(aenv(env), a);
    } catch (e) {
      throw new ToolError(e instanceof Error ? e.message : String(e));
    }
  });
}

registerTool("get_planning_inputs", "The planning inputs the owner has entered (age, accounts, debts, match formula, goals, essential categories, order of steps). Call it to see what is set before asking the owner for something.", {}, {}, async (_c, _a, env) => ({ inputs: await loadProfile(env.s) }));

const CATALOG_DESC: Record<keyof typeof CATALOG_FUNCTIONS, string> = {
  catalog_overview: "The dated product catalog (savings rates, I bonds, credit cards) with each entry's as-of date, source link and whether it is stale (older than 30 days). Product facts always come from here, never from memory.",
  rate_compare: "Compare the owner's savings and cash accounts with the catalog's rates: extra interest per year, minimums, promotions and conditions, with sources and as-of dates. Facts only, no ranking.",
  idle_cash_cost: "What cash sitting in low-rate accounts costs per year compared with the highest non-promotional rate in the catalog.",
  card_rewards_optimizer: "Run the last 12 months of spending against each catalog card's reward rates, net of annual fee, including the best card per category. Skips cards whose rates aren't captured.",
};
for (const [name, fn] of Object.entries(CATALOG_FUNCTIONS)) {
  registerTool(name, CATALOG_DESC[name as keyof typeof CATALOG_FUNCTIONS], {}, {}, async (_c, _a, env) => (fn as (e: AnalystEnv) => Promise<unknown>)(aenv(env)));
}
