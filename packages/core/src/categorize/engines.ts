/**
 * Swappable categorization engines. Every engine implements `Categorizer` (description -> [category, probability]), so the
 * cascade doesn't care which one runs. Engines: logistic regression (the default, same as the Python app), merchant
 * memory, and an optional external decision model. `chain` combines engines.
 */
import { DEFAULT_CONFIG, type CoreConfig } from "../config/defaults";
import { fetchLabeled, getCategories, getSetting } from "../repo";
import type { FetchLike } from "../llm/client";
import type { Storage } from "../storage/types";
import { cleanDescription } from "../text";
import { TextClassifier, loadClassifier, noClassifier, type Categorizer, type Prediction } from "./classifier";

// ---------------------------------------------------------------- merchant memory
/**
 * "I have filed this merchant before": exact match on the cleaned description against the labeled history. Confidence is
 * the share of past labels for the winning category, discounted for small samples: share * n / (n + 0.5). One label gives
 * 0.67, five consistent labels 0.91, ten 0.95, so a single past label alone never auto-accepts at the 0.90 threshold.
 */
export class MerchantMemory implements Categorizer {
  private byKey = new Map<string, Map<string, number>>();

  constructor(labeled: ReadonlyArray<{ description: string | null; category: string | null }>) {
    for (const r of labeled) {
      if (!r.description || !r.category) continue;
      const key = cleanDescription(r.description);
      if (!key) continue;
      const counts = this.byKey.get(key) ?? new Map<string, number>();
      counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
      this.byKey.set(key, counts);
    }
  }

  get size(): number {
    return this.byKey.size;
  }

  async predict(descriptions: readonly string[]): Promise<Prediction[]> {
    return descriptions.map((d): Prediction => {
      const counts = this.byKey.get(cleanDescription(String(d)));
      if (!counts) return ["", 0];
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      const [best, n] = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]!;
      return [best, (n / total) * (total / (total + 0.5))];
    });
  }
}

// ---------------------------------------------------------------- chain
/**
 * Ask each engine in turn for the rows still unresolved. The first engine whose confidence reaches `threshold` settles a
 * row; if none does, the most confident guess is returned (the cascade pre-fills the review queue with it).
 */
export class ChainCategorizer implements Categorizer {
  constructor(private engines: readonly Categorizer[], private threshold: number) {}

  async predict(descriptions: readonly string[]): Promise<Prediction[]> {
    const best: Prediction[] = descriptions.map((): Prediction => ["", 0]);
    let open = descriptions.map((_, i) => i);
    for (const engine of this.engines) {
      if (!open.length) break;
      const preds = await engine.predict(open.map((i) => descriptions[i]!));
      const still: number[] = [];
      open.forEach((i, n) => {
        const p = preds[n]!;
        if (p[0] && p[1] > best[i]![1]) best[i] = p;
        if (!(p[0] && p[1] >= this.threshold)) still.push(i);
      });
      open = still;
    }
    return best;
  }
}

// ---------------------------------------------------------------- decision model
export interface DecisionModelOptions {
  /** POST endpoint. Receives {text, labels}; answers {probabilities: {label: p}} or {results: [{label, probability}]}. */
  url: string;
  labels: readonly string[];
  fetchFn?: FetchLike;
  /** Sent as `Authorization: Bearer <key>` when present. Comes from the secret store, never from the database. */
  apiKey?: string | null;
  timeoutMs?: number;
  workers?: number;
}

/**
 * An optional engine backed by a decision model served over HTTP (it returns a probability per category, no generated
 * text). Anything that goes wrong for a row gives ["", 0], so the cascade falls through. NOTE: this sends transaction
 * descriptions to `url`. It is only built when the owner has turned it on, and a hosted endpoint means the text leaves
 * this machine.
 */
export class DecisionModelEngine implements Categorizer {
  constructor(private o: DecisionModelOptions) {}

  private async one(text: string): Promise<Prediction> {
    const f = this.o.fetchFn ?? ((url, init) => fetch(url, init) as ReturnType<FetchLike>);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.o.timeoutMs ?? 15_000);
    try {
      const r = await f(this.o.url, { method: "POST", headers: { "content-type": "application/json", ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}) }, body: JSON.stringify({ text, labels: this.o.labels }), signal: ctl.signal });
      if (!r.ok) return ["", 0];
      const body = (await r.json()) as { probabilities?: Record<string, number>; results?: Array<{ label: string; probability: number }> };
      const probs = body.probabilities ?? Object.fromEntries((body.results ?? []).map((x) => [x.label, x.probability]));
      const known = this.o.labels.map((l) => [l, Number(probs[l])] as const).filter(([, p]) => Number.isFinite(p) && p >= 0);
      if (!known.length) return ["", 0];
      const sum = known.reduce((a, [, p]) => a + p, 0);
      const [label, p] = known.sort((a, b) => b[1] - a[1])[0]!;
      return [label, sum > 1.5 ? p / sum : Math.min(1, p)]; // accept scores that aren't normalized
    } catch {
      return ["", 0];
    } finally {
      clearTimeout(timer);
    }
  }

  async predict(descriptions: readonly string[]): Promise<Prediction[]> {
    const out: Prediction[] = new Array(descriptions.length);
    let next = 0;
    const worker = async () => {
      while (next < descriptions.length) {
        const i = next++;
        out[i] = await this.one(String(descriptions[i]));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.o.workers ?? 4, descriptions.length) }, worker));
    return out;
  }
}

// ---------------------------------------------------------------- choosing an engine
export const ENGINE_IDS = ["logreg", "merchant+logreg", "decision+logreg"] as const;
export type EngineId = (typeof ENGINE_IDS)[number];

export const ENGINE_LABELS: Record<EngineId, string> = {
  logreg: "Text model (default, same as the Python app)",
  "merchant+logreg": "Merchant memory, then the text model",
  "decision+logreg": "External decision model, then the text model (sends descriptions to the endpoint)",
};

export interface CategorizerSettings {
  engine: EngineId;
  /** Confidence at or above which a guess is accepted without review. */
  threshold: number;
  decisionUrl: string;
  /** Opt-in. Without it the decision model is never called, whatever the engine says. */
  decisionEnabled: boolean;
}

export async function loadCategorizerSettings(s: Storage, cfg: Pick<CoreConfig, "mlThreshold"> = DEFAULT_CONFIG): Promise<CategorizerSettings> {
  const engine = (await getSetting(s, "categorizer_engine")) as EngineId | null;
  const t = Number(await getSetting(s, "ml_threshold"));
  return {
    engine: engine && (ENGINE_IDS as readonly string[]).includes(engine) ? engine : "logreg",
    threshold: Number.isFinite(t) && t > 0 && t <= 1 ? t : cfg.mlThreshold,
    decisionUrl: (await getSetting(s, "decision_url")) ?? "",
    decisionEnabled: (await getSetting(s, "decision_enabled")) === "1",
  };
}

/** Build the engine the owner picked from the saved settings and history. */
export async function buildEngine(s: Storage, st: CategorizerSettings, fetchFn?: FetchLike, apiKey?: string | null): Promise<Categorizer> {
  const text: Categorizer = (await loadClassifier(s)) ?? noClassifier;
  const parts: Categorizer[] = [];
  if (st.engine === "merchant+logreg") parts.push(new MerchantMemory(await fetchLabeled(s)));
  if (st.engine === "decision+logreg" && st.decisionEnabled && st.decisionUrl) {
    parts.push(new DecisionModelEngine({ url: st.decisionUrl, labels: await getCategories(s), fetchFn, apiKey }));
  }
  return parts.length ? new ChainCategorizer([...parts, text], st.threshold) : text;
}

// ---------------------------------------------------------------- testing engines on my own history
export interface EngineScore {
  engine: EngineId;
  rows: number;
  /** Share of held-out rows whose top guess is right. */
  accuracy: number;
  /** Share of held-out rows that reach the threshold and would be accepted without review. */
  autoAcceptRate: number;
  /** Of those auto-accepted rows, the share that were right. This is the number that matters. */
  autoAcceptAccuracy: number | null;
}

/**
 * Hold out every fifth labeled row, train on the rest, and score each engine on the held-out rows. The decision model
 * is only scored if `decision` is provided (it sends the held-out descriptions to its endpoint), on at most `sample` rows.
 */
export async function evaluateEngines(
  labeled: ReadonlyArray<{ description: string; category: string }>,
  opts: { threshold: number; engines?: readonly EngineId[]; decision?: Categorizer; sample?: number },
): Promise<EngineScore[]> {
  const train = labeled.filter((_, i) => i % 5 !== 0);
  let test = labeled.filter((_, i) => i % 5 === 0);
  if (new Set(train.map((r) => r.category)).size < 2) throw new Error("Need labeled rows in at least two categories to test an engine.");
  const text = TextClassifier.fit(train.map((r) => r.description), train.map((r) => r.category));
  const memory = new MerchantMemory(train);
  const engines = opts.engines ?? ENGINE_IDS;
  const out: EngineScore[] = [];
  for (const id of engines) {
    let engine: Categorizer;
    let rows = test;
    if (id === "logreg") engine = text;
    else if (id === "merchant+logreg") engine = new ChainCategorizer([memory, text], opts.threshold);
    else {
      if (!opts.decision) continue;
      engine = new ChainCategorizer([opts.decision, text], opts.threshold);
      if (opts.sample && test.length > opts.sample) rows = test.slice(0, opts.sample);
    }
    const preds = await engine.predict(rows.map((r) => r.description));
    const hits = preds.filter((p, i) => p[0] === rows[i]!.category).length;
    const auto = preds.map((p, i) => ({ p, i })).filter((x) => x.p[0] && x.p[1] >= opts.threshold);
    const autoHits = auto.filter((x) => x.p[0] === rows[x.i]!.category).length;
    out.push({ engine: id, rows: rows.length, accuracy: hits / rows.length, autoAcceptRate: auto.length / rows.length, autoAcceptAccuracy: auto.length ? autoHits / auto.length : null });
  }
  test = [];
  return out;
}
