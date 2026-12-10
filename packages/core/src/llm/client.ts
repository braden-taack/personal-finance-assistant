/**
 * LM Studio (OpenAI-compatible) client used as the categorization fallback and by the assistant. Port of llm.py.
 * Uses the standard `fetch`, injected so tests can script the server and the app can pick its own transport.
 */
import { DEFAULT_CONFIG, type CoreConfig } from "../config/defaults";

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>;

export interface ModelInfo {
  id: string;
  /** null when the server doesn't report load state (plain OpenAI-compatible servers). */
  loaded: boolean | null;
}

export type Example = [description: string, category: string, timesUsed: number];
export type Glossary = Record<string, string[]>;

export class LLMError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LLMError";
  }
}

export type LlmConfig = Pick<CoreConfig, "llmBaseUrl" | "llmModel" | "llmParallel" | "llmTimeoutMs" | "llmMaxTokens" | "agentMaxTokens" | "agentTimeoutMs">;

/** `preferred` if the server offers it, else the loaded model, else the first listed; null when none are offered. */
export function resolveModel(preferred: string | null | undefined, models: readonly ModelInfo[], fallbackPreferred = DEFAULT_CONFIG.llmModel): string | null {
  const want = preferred || fallbackPreferred;
  if (!models.length) return null;
  const ids = models.map((m) => m.id);
  if (ids.includes(want)) return want;
  return models.find((m) => m.loaded)?.id ?? ids[0]!;
}

/** Drop reasoning blocks some local models emit, then parse the first {...} object. */
export function extractJson(text: string): Record<string, unknown> | null {
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  const m = stripped.match(/\{[\s\S]*?\}/);
  if (!m) return null;
  try {
    const v: unknown = JSON.parse(m[0]);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** (system, user) messages. `examples` are similar past transactions and `glossary` maps categories to typical merchants. */
export function buildPrompt(
  description: string, amount: number, categories: readonly string[], hint?: string | null, examples?: readonly Example[] | null, glossary?: Glossary | null,
): [system: string, user: string] {
  let system =
    "You categorize one person's expense transactions. Choose exactly one category from the provided list. " +
    'Respond with ONLY a JSON object: {"category": "<one of the list>", "confidence": <number 0-1>}. Never invent categories.';
  const hasContext = (examples && examples.length > 0) || (glossary && Object.keys(glossary).length > 0);
  if (hasContext) {
    system +=
      " The categories are this person's own; follow how they used them in the past (the category examples and similar past transactions) " +
      "over general knowledge. Give confidence above 0.8 only when similar past transactions clearly support your choice; give 0.5 or less when they don't.";
  } else system += " Set confidence low if the merchant is ambiguous or unfamiliar.";
  const lines: string[] = [];
  if (glossary && Object.keys(glossary).length) {
    lines.push("Categories, with merchants this person filed under each:");
    for (const c of categories) lines.push(`- ${c}: ` + (glossary[c] ?? []).map((d) => d.slice(0, 40)).join("; "));
  } else lines.push(`Categories: ${JSON.stringify(categories)}`);
  if (examples && examples.length) {
    lines.push("Most similar past transactions (description -> category, times):");
    for (const [d, c, n] of examples) lines.push(`- "${d.slice(0, 60)}" -> ${c} (${n}x)`);
  }
  lines.push(`Transaction to categorize: ${description}\nAmount: ${amount.toFixed(2)}`);
  if (hint) lines.push(`A text classifier's unsure guess was '${hint}'.`);
  return [system, lines.join("\n")];
}

export interface CategorizeItem {
  description: string;
  amount: number;
  hint?: string | null;
  examples?: readonly Example[] | null;
}

export class LlmClient {
  private cfg: LlmConfig;
  constructor(
    cfg: LlmConfig = DEFAULT_CONFIG,
    private fetchFn: FetchLike = (url, init) => fetch(url, init) as ReturnType<FetchLike>,
  ) {
    this.cfg = { ...cfg };
  }

  /** Point the client at a different server (the owner can change the address in Settings without restarting). */
  setBaseUrl(url: string): void {
    this.cfg = { ...this.cfg, llmBaseUrl: url };
  }

  private get base() {
    return this.cfg.llmBaseUrl.replace(/\/+$/, "");
  }

  private async request(url: string, timeoutMs: number, init: { method?: string; body?: string } = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      return await this.fetchFn(url, { ...init, headers: init.body ? { "content-type": "application/json" } : undefined, signal: ctl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      return (await this.request(`${this.base}/models`, 3000)).ok;
    } catch {
      return false;
    }
  }

  /**
   * Chat-capable models the server offers, loaded first. [] when unreachable. Uses LM Studio's /api/v0/models (which
   * reports load state) and falls back to the standard /v1/models list. Embedding models are skipped.
   */
  async listModels(): Promise<ModelInfo[]> {
    const root = this.base.replace(/\/v1$/, "");
    let models: ModelInfo[];
    try {
      const r = await this.request(`${root}/api/v0/models`, 3000);
      if (!r.ok) throw new Error(String(r.status));
      const body = (await r.json()) as { data: Array<{ id: string; state?: string; type?: string }> };
      models = body.data.filter((m) => m.type !== "embeddings").map((m) => ({ id: m.id, loaded: m.state === "loaded" }));
    } catch {
      try {
        const r = await this.request(`${this.base}/models`, 3000);
        if (!r.ok) return [];
        const body = (await r.json()) as { data: Array<{ id: string }> };
        models = body.data.map((m) => ({ id: m.id, loaded: null }));
      } catch {
        return [];
      }
    }
    models = models.filter((m) => !m.id.toLowerCase().includes("embed"));
    return [...models.filter((m) => m.loaded), ...models.filter((m) => !m.loaded)];
  }

  /** `preferred` (default config model) if offered, else the loaded one, else the first. Null when the server is unreachable. */
  async resolveModel(preferred?: string | null): Promise<string | null> {
    return resolveModel(preferred, await this.listModels(), this.cfg.llmModel);
  }

  /** Ask the local LLM to pick a category. Returns [category, confidence 0-1], or ["", 0] on any failure. */
  async categorize(
    description: string, amount: number, categories: readonly string[],
    opts: { hint?: string | null; model?: string | null; examples?: readonly Example[] | null; glossary?: Glossary | null } = {},
  ): Promise<[string, number]> {
    const [system, user] = buildPrompt(description, amount, categories, opts.hint, opts.examples, opts.glossary);
    let content: string;
    try {
      const r = await this.request(`${this.base}/chat/completions`, this.cfg.llmTimeoutMs, {
        method: "POST",
        body: JSON.stringify({
          model: opts.model || this.cfg.llmModel,
          messages: [{ role: "system", content: system }, { role: "user", content: user }],
          temperature: 0.0,
          max_tokens: this.cfg.llmMaxTokens,
        }),
      });
      if (!r.ok) return ["", 0];
      content = ((await r.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content;
    } catch {
      return ["", 0];
    }
    const data = typeof content === "string" ? extractJson(content) : null;
    if (!data) return ["", 0];
    const cat = String(data.category ?? "").trim();
    const found = categories.find((c) => c.toLowerCase() === cat.toLowerCase()); // reject anything off-list
    if (!found) return ["", 0];
    const n = Number(data.confidence ?? 0);
    return [found, Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0];
  }

  /** categorize() for each item, up to `workers` requests at once. Results keep input order. */
  async categorizeMany(
    items: readonly CategorizeItem[], categories: readonly string[],
    opts: { model?: string | null; workers?: number; glossary?: Glossary | null } = {},
  ): Promise<Array<[string, number]>> {
    const results: Array<[string, number]> = new Array(items.length);
    const workers = Math.max(1, Math.floor(opts.workers ?? this.cfg.llmParallel));
    let next = 0;
    const run = async () => {
      while (next < items.length) {
        const i = next++;
        const it = items[i]!;
        results[i] = await this.categorize(it.description, it.amount, categories, { hint: it.hint, model: opts.model, examples: it.examples, glossary: opts.glossary });
      }
    };
    await Promise.all(Array.from({ length: Math.min(workers, items.length) }, run));
    return results;
  }

  /** One chat-completions call at temperature 0 (the agent's call). Returns the assistant message. Throws LLMError. */
  async chat(messages: readonly object[], opts: { tools?: readonly object[]; model?: string | null } = {}): Promise<{ role: string; content: string | null; tool_calls?: unknown[] }> {
    const body: Record<string, unknown> = { model: opts.model || this.cfg.llmModel, messages, temperature: 0.0, max_tokens: this.cfg.agentMaxTokens };
    if (opts.tools?.length) body.tools = opts.tools;
    let r;
    try {
      r = await this.request(`${this.base}/chat/completions`, this.cfg.agentTimeoutMs, { method: "POST", body: JSON.stringify(body) });
    } catch (e) {
      throw new LLMError(`Could not get an answer from the LLM at ${this.cfg.llmBaseUrl}: ${e instanceof Error ? e.message : e}`, { cause: e });
    }
    if (!r.ok) throw new LLMError(`LLM server returned ${r.status}: ${(await r.text()).slice(0, 300)}`);
    try {
      return ((await r.json()) as { choices: Array<{ message: { role: string; content: string | null; tool_calls?: unknown[] } }> }).choices[0]!.message;
    } catch (e) {
      throw new LLMError(`Could not get an answer from the LLM at ${this.cfg.llmBaseUrl}: ${e instanceof Error ? e.message : e}`, { cause: e });
    }
  }
}
