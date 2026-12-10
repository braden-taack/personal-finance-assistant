/**
 * Sparse TF-IDF vectorizers that reproduce scikit-learn's TfidfVectorizer defaults (raw term counts, smooth idf,
 * l2 normalization) for the two analyzers the Python classifier used: word 1-2-grams and char_wb 3-5-grams.
 */
import { cleanDescription } from "../text";

export type Analyzer = "word" | "char_wb";

export interface VectorizerSpec {
  analyzer: Analyzer;
  ngramRange: readonly [number, number];
}

export interface VectorizerState extends VectorizerSpec {
  /** term -> column index (alphabetical, like scikit-learn) */
  vocab: Record<string, number>;
  idf: number[];
}

export interface SparseVector {
  idx: number[];
  val: number[];
}

/** Terms of an already-cleaned document. Matches scikit-learn's word and char_wb analyzers. */
export function analyze(text: string, spec: VectorizerSpec): string[] {
  const [lo, hi] = spec.ngramRange;
  const out: string[] = [];
  if (spec.analyzer === "word") {
    const tokens = text.match(/[a-z0-9_]{2,}/g) ?? []; // (?u)\b\w\w+\b on text that is already lowercase ascii
    for (let n = lo; n <= Math.min(hi, tokens.length); n++) {
      for (let i = 0; i + n <= tokens.length; i++) out.push(tokens.slice(i, i + n).join(" "));
    }
    return out;
  }
  for (const word of text.replace(/\s+/g, " ").split(" ").filter(Boolean)) {
    const w = ` ${word} `;
    for (let n = lo; n <= hi; n++) {
      let offset = 0;
      out.push(w.slice(offset, offset + n));
      while (offset + n < w.length) {
        offset++;
        out.push(w.slice(offset, offset + n));
      }
      if (offset === 0) break; // a word shorter than n is counted once
    }
  }
  return out;
}

export function fitVectorizer(docs: readonly string[], spec: VectorizerSpec, minDf = 1): VectorizerState {
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(analyze(d, spec))) df.set(t, (df.get(t) ?? 0) + 1);
  const terms = [...df.keys()].filter((t) => df.get(t)! >= minDf).sort();
  const n = docs.length;
  const vocab: Record<string, number> = {};
  terms.forEach((t, i) => (vocab[t] = i));
  return { ...spec, vocab, idf: terms.map((t) => Math.log((1 + n) / (1 + df.get(t)!)) + 1) };
}

/** l2-normalized TF-IDF vector for one cleaned document. Unseen terms are ignored. */
export function transformOne(text: string, v: VectorizerState): SparseVector {
  const counts = new Map<number, number>();
  for (const t of analyze(text, v)) {
    const i = v.vocab[t];
    if (i !== undefined) counts.set(i, (counts.get(i) ?? 0) + 1);
  }
  const idx = [...counts.keys()].sort((a, b) => a - b);
  const val = idx.map((i) => counts.get(i)! * v.idf[i]!);
  const norm = Math.sqrt(val.reduce((a, x) => a + x * x, 0));
  return { idx, val: norm > 0 ? val.map((x) => x / norm) : val };
}

/** Concatenate several vectors' columns (scikit-learn's FeatureUnion). */
export function concat(parts: readonly SparseVector[], widths: readonly number[]): SparseVector {
  const idx: number[] = [];
  const val: number[] = [];
  let offset = 0;
  parts.forEach((p, k) => {
    p.idx.forEach((i, j) => {
      idx.push(i + offset);
      val.push(p.val[j]!);
    });
    offset += widths[k]!;
  });
  return { idx, val };
}

export const cleaned = (descriptions: readonly string[]) => descriptions.map((d) => cleanDescription(String(d)));
