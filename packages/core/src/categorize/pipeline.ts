/** Categorization cascade: savings rules -> ML -> LLM (parallel, with my history as context) -> manual review. Port of pipeline.py. */
import { DEFAULT_CONFIG, type CoreConfig } from "../config/defaults";
import { fetchLabeled, getCategories, getSetting } from "../repo";
import type { Storage } from "../storage/types";
import { savingsRule } from "../text";
import type { LlmClient } from "../llm/client";
import { noClassifier, type Categorizer } from "./classifier";
import { ExampleIndex } from "./retrieval";

export interface CategorizeInput {
  description: string;
  amount: number;
  /** A category already known (e.g. from the file itself). Such rows are kept as source 'import'. */
  category?: string | null;
}

export interface Categorized<T extends CategorizeInput = CategorizeInput> {
  row: T;
  category: string | null;
  cat_source: "import" | "rule" | "ml" | "llm" | null;
  cat_confidence: number | null;
  needs_review: 0 | 1;
}

export interface CategorizeOptions {
  /** Ask the LLM about rows the ML model is unsure of. Default true. */
  useLlm?: boolean;
  cfg?: CoreConfig;
  /** The ML engine. Default: none (every row without a rule goes to the LLM or review). */
  ml?: Categorizer;
  llm?: LlmClient;
}

/** The model chosen in the app, else the configured default (availability is checked by LlmClient.resolveModel). */
export async function llmModelSetting(s: Storage, cfg: Pick<CoreConfig, "llmModel"> = DEFAULT_CONFIG): Promise<string> {
  return (await getSetting(s, "llm_model")) || cfg.llmModel;
}

export async function llmParallelSetting(s: Storage, cfg: Pick<CoreConfig, "llmParallel"> = DEFAULT_CONFIG): Promise<number> {
  return Math.max(1, Math.trunc(Number(await getSetting(s, "llm_parallel")) || cfg.llmParallel));
}

/**
 * Fill category / cat_source / cat_confidence / needs_review for rows. Rows that already carry a category keep it as
 * source 'import' and later serve as training data. Fidelity-style "Investing Transfer" / "Savings Transfer" rows are
 * mapped by rule. Everything else goes ML -> LLM -> manual review. The LLM's answer pre-fills the review queue but is
 * never auto-accepted while cfg.llmThreshold > 1 (its stated confidence didn't predict correctness on my data).
 */
export async function categorizeRows<T extends CategorizeInput>(
  s: Storage, rows: readonly T[], opts: CategorizeOptions = {},
): Promise<{ rows: Categorized<T>[]; llmModel: string | null }> {
  const cfg = opts.cfg ?? DEFAULT_CONFIG;
  const ml = opts.ml ?? noClassifier;
  const out: Categorized<T>[] = rows.map((row) => {
    const has = row.category != null && String(row.category).trim() !== "";
    return { row, category: has ? row.category! : null, cat_source: has ? "import" : null, cat_confidence: has ? 1 : null, needs_review: 0 };
  });

  const cats = await getCategories(s);
  out.forEach((o) => {
    if (o.category) return;
    const rule = savingsRule(String(o.row.description));
    if (rule && cats.includes(rule)) Object.assign(o, { category: rule, cat_source: "rule", cat_confidence: 1 });
  });

  const todo = out.map((o, i) => i).filter((i) => !out[i]!.category);
  if (!todo.length) return { rows: out, llmModel: null };

  const preds = await ml.predict(todo.map((i) => String(out[i]!.row.description)));
  const unsure: Array<{ i: number; cat: string; conf: number }> = [];
  todo.forEach((i, n) => {
    const [cat, conf] = preds[n]!;
    if (cat && conf >= cfg.mlThreshold) Object.assign(out[i]!, { category: cat, cat_source: "ml", cat_confidence: conf });
    else unsure.push({ i, cat, conf });
  });

  // LLM pass for everything the ML model wasn't sure about, several requests at once, with my history as context.
  let answers: Array<[string, number]> = unsure.map(() => ["", 0]);
  let model: string | null = null;
  if (opts.useLlm !== false && opts.llm && unsure.length && cats.length) {
    model = await opts.llm.resolveModel(await llmModelSetting(s, cfg));
    if (model) {
      const index = new ExampleIndex(await fetchLabeled(s));
      const items = unsure.map(({ i, cat }) => ({
        description: String(out[i]!.row.description), amount: Number(out[i]!.row.amount), hint: cat || null, examples: index.similar(String(out[i]!.row.description)),
      }));
      answers = await opts.llm.categorizeMany(items, cats, { model, workers: await llmParallelSetting(s, cfg), glossary: index.glossary() });
    }
  }

  unsure.forEach(({ i, cat, conf }, n) => {
    const [lcat, lconf] = answers[n]!;
    const o = out[i]!;
    if (lcat && lconf >= cfg.llmThreshold) return void Object.assign(o, { category: lcat, cat_source: "llm", cat_confidence: lconf });
    // Final fallback: flag for a human, pre-filled with the LLM's answer if it gave one, else the ML guess.
    if (lcat) Object.assign(o, { category: lcat, cat_source: "llm", cat_confidence: lconf, needs_review: 1 });
    else Object.assign(o, { category: cat || null, cat_source: cat ? "ml" : null, cat_confidence: cat ? conf : null, needs_review: 1 });
  });
  return { rows: out, llmModel: model };
}
