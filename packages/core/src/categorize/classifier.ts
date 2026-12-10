/**
 * The ML categorizer: TF-IDF (word 1-2-grams + char_wb 3-5-grams) -> multinomial logistic regression with probabilities.
 * Replaces classifier.py (scikit-learn). Retraining is just `trainClassifier`; it uses whatever categories exist in
 * the labeled data, so renaming categories and relabeling rows then retraining works.
 */
import { DEFAULT_CONFIG, type CoreConfig } from "../config/defaults";
import { fetchLabeled, getCategories, getSetting, setSetting } from "../repo";
import type { Storage } from "../storage/types";
import { cleaned, concat, fitVectorizer, transformOne, type SparseVector, type VectorizerState } from "./tfidf";
import { predictProba, trainLogReg, type LogRegModel } from "./logreg";

export type Prediction = [category: string, confidence: number];

/** A categorization engine. `("", 0)` means "no opinion". Engines are swappable (see M5a). */
export interface Categorizer {
  predict(descriptions: readonly string[]): Promise<Prediction[]>;
}

const WORD = { analyzer: "word", ngramRange: [1, 2] } as const;
const CHAR = { analyzer: "char_wb", ngramRange: [3, 5] } as const;
/** The strength of regularization; same as the Python model (C=10). */
const C = 10;

export interface ClassifierState {
  v: 1;
  classes: string[];
  word: VectorizerState;
  char: VectorizerState;
  nFeatures: number;
  weights: number[];
  intercept: number[];
}

export class TextClassifier implements Categorizer {
  private model: LogRegModel;
  constructor(private state: ClassifierState) {
    this.model = { nFeatures: state.nFeatures, nClasses: state.classes.length, weights: Float64Array.from(state.weights), intercept: Float64Array.from(state.intercept) };
  }

  get classes(): readonly string[] {
    return this.state.classes;
  }

  private vector(clean: string): SparseVector {
    const { word, char } = this.state;
    return concat([transformOne(clean, word), transformOne(clean, char)], [word.idf.length, char.idf.length]);
  }

  predictSync(descriptions: readonly string[]): Prediction[] {
    return cleaned(descriptions).map((d) => {
      const proba = predictProba(this.model, this.vector(d));
      let best = 0;
      for (let k = 1; k < proba.length; k++) if (proba[k]! > proba[best]!) best = k;
      return [this.state.classes[best]!, proba[best]!];
    });
  }

  async predict(descriptions: readonly string[]): Promise<Prediction[]> {
    return this.predictSync(descriptions);
  }

  toJSON(): string {
    return JSON.stringify(this.state);
  }

  static fromJSON(json: string): TextClassifier {
    const state = JSON.parse(json) as ClassifierState;
    if (state.v !== 1) throw new Error(`Unknown classifier format ${state.v}`);
    return new TextClassifier(state);
  }

  /** Fit on (description, category) pairs. Rows are weighted so every class counts equally ("balanced"). */
  static fit(descriptions: readonly string[], categories: readonly string[], maxIter = 300): TextClassifier {
    const docs = cleaned(descriptions);
    const classes = [...new Set(categories)].sort();
    const word = fitVectorizer(docs, WORD);
    const char = fitVectorizer(docs, CHAR);
    const widths = [word.idf.length, char.idf.length];
    const X = docs.map((d) => concat([transformOne(d, word), transformOne(d, char)], widths));
    const y = categories.map((c) => classes.indexOf(c));
    const counts = classes.map((_, k) => y.filter((v) => v === k).length);
    const sampleWeight = y.map((k) => docs.length / (classes.length * counts[k]!));
    const nFeatures = widths[0]! + widths[1]!;
    const m = trainLogReg(X, y, nFeatures, classes.length, { C, sampleWeight, maxIter });
    const round = (a: Float64Array) => Array.from(a, (v) => Math.round(v * 1e4) / 1e4);
    return new TextClassifier({ v: 1, classes, word, char, nFeatures, weights: round(m.weights), intercept: round(m.intercept) });
  }
}

/** Stratified k-fold accuracy (each class spread across folds in order, like StratifiedKFold without shuffling). */
export function crossValidate(descriptions: readonly string[], categories: readonly string[], folds: number): number {
  const fold = new Array<number>(descriptions.length);
  const seen = new Map<string, number>();
  categories.forEach((c, i) => {
    const n = seen.get(c) ?? 0;
    seen.set(c, n + 1);
    fold[i] = n % folds;
  });
  let correct = 0;
  let total = 0;
  for (let f = 0; f < folds; f++) {
    const trainIdx = descriptions.map((_, i) => i).filter((i) => fold[i] !== f);
    const testIdx = descriptions.map((_, i) => i).filter((i) => fold[i] === f);
    const clf = TextClassifier.fit(trainIdx.map((i) => descriptions[i]!), trainIdx.map((i) => categories[i]!), 150);
    const preds = clf.predictSync(testIdx.map((i) => descriptions[i]!));
    testIdx.forEach((i, j) => {
      total++;
      if (preds[j]![0] === categories[i]) correct++;
    });
  }
  return total ? correct / total : 0;
}

export interface TrainMetrics {
  rows: number;
  categories: number;
  cv_accuracy: number | null;
  classes: string[];
}

const MODEL_KEY = "ml_classifier";

/** Train on all labeled data and save the model. Throws when there is too little data. */
export async function trainClassifier(s: Storage, cfg: Pick<CoreConfig, "minTrainRows"> = DEFAULT_CONFIG): Promise<TrainMetrics> {
  const active = new Set(await getCategories(s));
  const labeled = (await fetchLabeled(s)).filter((r) => active.has(r.category));
  const nCats = new Set(labeled.map((r) => r.category)).size;
  if (labeled.length < cfg.minTrainRows || nCats < 2) {
    throw new Error(`Need at least ${cfg.minTrainRows} labeled rows across 2+ categories (have ${labeled.length} rows, ${nCats} categories).`);
  }
  const descriptions = labeled.map((r) => r.description);
  const categories = labeled.map((r) => r.category);
  const counts = new Map<string, number>();
  for (const c of categories) counts.set(c, (counts.get(c) ?? 0) + 1);
  const folds = Math.min(5, Math.min(...counts.values()));
  const cv = folds >= 2 ? crossValidate(descriptions, categories, folds) : null;
  const clf = TextClassifier.fit(descriptions, categories);
  await setSetting(s, MODEL_KEY, clf.toJSON());
  return { rows: labeled.length, categories: nCats, cv_accuracy: cv, classes: [...clf.classes] };
}

export async function loadClassifier(s: Storage): Promise<TextClassifier | null> {
  const json = await getSetting(s, MODEL_KEY);
  return json ? TextClassifier.fromJSON(json) : null;
}

/** An engine with no opinion, used when no model has been trained. */
export const noClassifier: Categorizer = { predict: async (d) => d.map((): Prediction => ["", 0]) };
