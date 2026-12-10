/**
 * The finance assistant: an LLM (temperature 0) that answers only from tool results. Port of agent.py.
 *
 * How answers stay grounded in the database:
 *  - every figure is computed by a tool; the prompt forbids the model from doing math or recalling numbers;
 *  - changes are only ever *staged* by tools and applied after the user approves them;
 *  - before an answer is shown, every number and date in it is checked against the tool results of this conversation
 *    (checkGrounding). Unverifiable figures send the model back to fetch real data once or twice; if it still can't back
 *    them up, the answer is shown with a visible warning.
 */
import { DEFAULT_CONFIG, SHARED_SPLIT, type CoreConfig } from "../config/defaults";
import { todayIso } from "../db/migrations";
import { LLMError } from "../llm/client";
import { Context, evidenceText, runTool, schemas, type ToolEnv } from "./tools";

const MAX_GROUNDING_RETRIES = 2;
const MAX_HISTORY_MESSAGES = 60;

const pad = (n: number) => String(n).padStart(2, "0");
const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const dayMs = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
const monthShift = (month: string, n: number) => { const t = +month.slice(0, 4) * 12 + (+month.slice(5, 7) - 1) + n; return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`; };

/** Relative periods worked out in code, so the model never has to do calendar arithmetic. */
export function calendarFacts(today: string): string {
  const cur = today.slice(0, 7);
  const year = +today.slice(0, 4);
  return `this month = ${cur}; last month = ${monthShift(cur, -1)}; the month before last = ${monthShift(cur, -2)}; ` +
    `this year = ${year}; last year = ${year - 1}; year to date = ${year}-01-01 to ${today}; ` +
    `last 30 days = ${isoDay(dayMs(today) - 30 * 86_400_000)} to ${today}; last 12 months = ${monthShift(cur, -12)}-01 to ${today}`;
}

export function systemPrompt(today: string): string {
  const pct = `${Math.round(SHARED_SPLIT * 100)}%`;
  return `You are the assistant inside a personal finance app. Today is ${today} (current month ${today.slice(0, 7)}).
You work for one person, using only the app's database through your tools.
Calendar facts, already worked out for you (never work dates out yourself; for other phrases such as a quarter, a week or a month name, call resolve_period): ${calendarFacts(today)}.
The current month is still in progress, so it is never "last month".

GROUNDING RULES (most important):
1. Every number, date, id, category, merchant or bank you state must come from a tool result in this conversation. \
Never estimate, guess, round differently, or remember figures. If you need a number, call a tool.
2. Never do arithmetic yourself. Totals, averages, highs, lows, counts, differences and trends come from the aggregate, \
trend, budget_vs_actual and other tools. If no tool gives the figure, say you can't compute it.
3. If a tool returns nothing, an error, or only part of what was asked, say so plainly. Do not fill gaps. \
If a result says truncated or shows fewer rows than matched, say that.
4. If the question is ambiguous (which month? which category?), either ask, or state the assumption you used \
(for example "this month = ${today.slice(0, 7)}") and use it in the tool call. \
Do not narrow the time range on your own: "in total", "overall", "ever" or no period at all mean ALL data, so leave \
the month filter out (and say which dates the data covers); use the current month only when the user says "this month", \
"now" or asks about the budget. \
For a whole year ("this year", "so far this year", "year to date") pass year to budget_vs_actual and income_summary, or \
start_date and end_date to aggregate and query_transactions.
5. Look up ids with query_transactions or list_review_queue; never invent them. Use exact category and bank names \
from get_overview.
6. Changing data: write tools only PROPOSE an action. Nothing changes until the user clicks Approve. Say "I proposed ..." \
and never "I changed ..." until a message tells you the action was approved and applied.
7. Use my_share (the default, what the dashboard calls spending) unless the user asks for the full or gross amount; say which \
figure you used when it matters: "my share" (shared rows count ${pct}) vs full amount. \
Budget difference = Budget - Actual, positive = under budget.
8. You cannot see why an earlier reply failed. If asked about your own errors, rely only on "[app notice]" messages \
and otherwise say you don't know; never guess at a cause.
9. Be concise. Quote figures exactly as the tools return them, as dollars with 2 decimals. Use short tables or bullets \
for lists. Give no financial advice beyond what the data shows.
10. Planning and analysis tools (savings_rate, planning_waterfall, debt_payoff_planner, contribution_room and the other \
analyst tools) return their inputs, assumptions and missing_inputs with the numbers. State the assumptions that matter. \
If missing_inputs is not empty, tell the user exactly what is missing and that they can enter it on the Planning page; \
never invent a missing input. Present options and trade-offs, say the result is informational, and don't tell the user \
what they should do with their money.
11. Product facts (rates, fees, reward rates, limits) come only from the catalog tools. Always give the as-of date and the \
source of every catalog figure you quote, say when an entry is stale, and never recommend a product that isn't in the \
catalog. The catalog lists facts, not rankings; do not rank or endorse institutions.`;
}

// ---------------------------------------------------------------- grounding check
const NUMBER = /(?<![\w.])[-−]?\$?[-−]?\d[\d,]*(?:\.\d+)?%?/g;
const DATE_TOKEN = /\b\d{4}-\d{2}(?:-\d{2})?\b/g;
const LIST_MARKER = /^\s*\d{1,2}[.)]\s/gm;
const SMALL_INT = 20; // bare integers up to this are treated as counts/ordinals, not figures

const evidenceNumbers = (texts: readonly string[]): number[] => texts.flatMap((t) => (t.replace(/,/g, "").match(/\d+(?:\.\d+)?/g) ?? []).map(Number));

/**
 * Numbers and dates in `answer` that appear nowhere in `evidence` (tool results, the user's messages and approval
 * notes). A figure matches if it equals an evidence number at the precision the answer shows ($1,234.6 matches 1234.56;
 * 12% matches 0.12 or 12). Bare integers up to 20 are exempt (counts, ordinals).
 */
export function checkGrounding(rawAnswer: string, evidence: readonly string[]): string[] {
  // models sometimes type dates and numbers with typographic hyphens (U+2011 non-breaking, en and em dashes); without this
  // those would slip past the date and number patterns unchecked
  const answer = rawAnswer.replace(/[\u2010-\u2015\u2212\uFE63\uFF0D]/g, "-");
  const blob = evidence.join(" ");
  const missing: string[] = [];
  for (const d of answer.match(DATE_TOKEN) ?? []) if (!blob.includes(d) && !missing.includes(d)) missing.push(d);
  const text = answer.replace(DATE_TOKEN, " ").replace(LIST_MARKER, " ");
  const known = evidenceNumbers(evidence);
  for (const tok of text.match(NUMBER) ?? []) {
    const raw = tok.replace(/−/g, "-").replace(/\$/g, "").replace(/,/g, "").replace(/%+$/, "");
    const x = Math.abs(Number(raw));
    if (Number.isNaN(x)) continue;
    const decimals = raw.includes(".") ? raw.split(".")[1]!.length : 0;
    if (decimals === 0 && !tok.includes("$") && !tok.endsWith("%") && x <= SMALL_INT) continue;
    const tol = 0.5 * 10 ** -decimals + 1e-9;
    const pct = tok.endsWith("%");
    const ok = known.some((e) => Math.abs(e - x) <= tol || (pct && Math.abs(e * 100 - x) <= tol));
    if (!ok && !missing.includes(tok)) missing.push(tok);
  }
  return missing;
}

// ---------------------------------------------------------------- text-form tool calls and reasoning blocks
const THINK = /<think>[\s\S]*?<\/think>/g;
const TEXT_CALL = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
const stripThink = (t: string | null | undefined) => (t ?? "").replace(THINK, "").trim();

export interface WireToolCall {
  id?: string;
  type?: string;
  function: { name: string; arguments?: string | Record<string, unknown> };
}

/** Some local models print tool calls as <tool_call>{...}</tool_call> text instead of using the tools field. */
export function textToolCalls(content: string | null | undefined): WireToolCall[] {
  const calls: WireToolCall[] = [];
  let i = 0;
  for (const m of (content ?? "").matchAll(TEXT_CALL)) {
    try {
      const d = JSON.parse(m[1]!) as { name: string; arguments?: unknown; parameters?: unknown };
      if (typeof d.name !== "string") throw new Error("no name");
      const args = d.arguments ?? d.parameters ?? {};
      calls.push({ id: `text-${i}`, type: "function", function: { name: d.name, arguments: typeof args === "object" && args !== null && !Array.isArray(args) ? JSON.stringify(args) : (args as string) } });
    } catch {
      /* skip malformed */
    }
    i++;
  }
  return calls;
}

// ---------------------------------------------------------------- the agent
export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

/** What one question produced: the answer, the tool calls behind it, and any grounding warning. */
export interface Turn {
  answer: string;
  calls: ToolCallRecord[];
  ungrounded: string[];
  /** What went wrong along the way (empty replies, rejected figures). */
  events: string[];
  /** Ids of actions proposed this turn (not yet applied). */
  staged: number[];
  error: string | null;
}

export type Message = { role: string; content?: string | null; tool_calls?: unknown[]; tool_call_id?: string; [k: string]: unknown };
export type ChatFn = (messages: readonly Message[], opts: { tools: readonly object[]; model: string }) => Promise<Message>;

export class Agent {
  ctx = new Context();
  messages: Message[] = [];
  evidence: string[];

  constructor(public model: string, private chat: ChatFn, private env: ToolEnv, private cfg: Pick<CoreConfig, "agentMaxSteps"> = DEFAULT_CONFIG) {
    const today = this.today();
    this.evidence = [today, today.slice(0, 7)];
  }

  private today = () => (this.env.today ?? todayIso)();

  /** Tell the model something that happened outside the chat (e.g. the user approved an action). */
  note(text: string): void {
    this.messages.push({ role: "user", content: `[app notice] ${text}` });
    this.evidence.push(text);
  }

  /** Earlier turns keep their conclusions but drop bulky tool output; the model re-fetches if it needs it. */
  private compactHistory(): void {
    for (const m of this.messages) if (m.role === "tool" && !String(m.content).startsWith("[earlier")) m.content = "[earlier tool output omitted; call the tool again if you need the data]";
    if (this.messages.length > MAX_HISTORY_MESSAGES) {
      this.messages.splice(0, this.messages.length - MAX_HISTORY_MESSAGES);
      while (this.messages.length && this.messages[0]!.role !== "user") this.messages.shift(); // never start on an orphaned tool reply
    }
  }

  async ask(question: string): Promise<Turn> {
    this.compactHistory();
    this.messages.push({ role: "user", content: question });
    this.evidence.push(question);
    const turn: Turn = { answer: "", calls: [], ungrounded: [], events: [], staged: [], error: null };
    let candidate: [string, string[]] | null = null; // newest non-empty answer that failed the figures check
    let retries = 0;
    for (let step = 0; step < this.cfg.agentMaxSteps; step++) {
      let msg: Message;
      try {
        msg = await this.chat([{ role: "system", content: systemPrompt(this.today()) }, ...this.messages], { tools: schemas(), model: this.model });
      } catch (e) {
        if (!(e instanceof LLMError)) throw e;
        turn.error = e.message;
        turn.answer = "I couldn't reach the language model, so I can't answer right now.";
        return turn;
      }
      const content = stripThink(msg.content);
      const calls = (msg.tool_calls as WireToolCall[] | undefined)?.length ? (msg.tool_calls as WireToolCall[]) : textToolCalls(msg.content);

      if (calls.length) {
        this.messages.push({ role: "assistant", content: content || null, tool_calls: calls });
        for (const c of calls) await this.runCall(c, turn);
        continue;
      }

      let nudge: string;
      if (content) {
        this.messages.push({ role: "assistant", content });
        const bad = checkGrounding(content, this.evidence);
        if (!bad.length) return this.finish(turn, content, []);
        candidate = [content, bad];
        turn.events.push(`Figures not found in the data were rejected: ${bad.join(", ")}.`);
        nudge =
          `These figures in your answer do not appear in any tool result: ${bad.join(", ")}. ` +
          "Do not state numbers you did not get from a tool (and do not add up figures yourself). " +
          "Fetch the real values with the right tool, or remove the claim and say the data isn't " +
          "available. Then answer again, briefly.";
      } else {
        // reasoning models can spend the whole token budget thinking and return no answer text
        turn.events.push("The model returned an empty reply.");
        nudge = "Your last reply was empty. Give the final answer now, briefly, using only the tool results above.";
      }
      if (retries >= MAX_GROUNDING_RETRIES) break;
      retries++;
      this.messages.push({ role: "user", content: `[app notice] ${nudge}` });
    }

    if (candidate) return this.finish(turn, candidate[0], candidate[1]); // better to show the newest answer with a visible warning than nothing
    turn.answer = `The model didn't produce a readable answer${turn.calls.length ? ", though it did fetch data (see Data used)." : "."} Please try again.`;
    return this.finish(turn, turn.answer, []);
  }

  private finish(turn: Turn, answer: string, ungrounded: string[]): Turn {
    turn.answer = answer;
    turn.ungrounded = ungrounded;
    if (turn.events.length) {
      // so the model can answer "what went wrong?" from facts, not guesses
      this.note(`About your previous answer: ${turn.events.join(" ")}${ungrounded.length ? " The figures shown to the user carry a warning." : ""}`);
    }
    return turn;
  }

  private async runCall(call: WireToolCall, turn: Turn): Promise<void> {
    const fn = call.function;
    let args: Record<string, unknown> = {};
    let result: Record<string, unknown>;
    try {
      args = typeof fn.arguments === "string" ? (JSON.parse(fn.arguments || "{}") as Record<string, unknown>) : (fn.arguments ?? {});
      result = await runTool(this.ctx, fn.name, args, this.env);
    } catch {
      args = {};
      result = { error: "Tool arguments were not valid JSON." };
    }
    const text = evidenceText(result);
    this.evidence.push(text);
    turn.calls.push({ name: fn.name, args, result });
    if (result.status === "pending_user_approval") turn.staged.push(result.action_id as number);
    this.messages.push({ role: "tool", tool_call_id: call.id ?? fn.name, content: text });
  }
}
