/**
 * Similar labeled transactions for the LLM prompt, so it follows my categorization conventions. Port of retrieval.py:
 * descriptions are normalized with cleanDescription and compared with char_wb 3-5-gram TF-IDF (cosine similarity),
 * which copes with store numbers, truncation and bank-specific suffixes.
 */
import { cleanDescription } from "../text";
import { fitVectorizer, transformOne, type SparseVector, type VectorizerState } from "./tfidf";

export type Example = [description: string, category: string, timesUsed: number];

interface Entry {
  key: string;
  category: string;
  description: string;
  n: number;
  vec: SparseVector;
}

const SPEC = { analyzer: "char_wb", ngramRange: [3, 5] } as const;

export class ExampleIndex {
  private entries: Entry[] = [];
  private vectorizer: VectorizerState | null = null;

  /** `labeled` needs description and category. */
  constructor(labeled: ReadonlyArray<{ description: string | null; category: string | null }>) {
    // one entry per (merchant, category), remembering how often it was used
    const groups = new Map<string, Omit<Entry, "vec">>();
    for (const r of labeled) {
      if (r.description == null || r.category == null) continue;
      const key = cleanDescription(String(r.description));
      if (!key) continue;
      const id = `${key}\u0000${r.category}`;
      const g = groups.get(id);
      if (g) g.n++;
      else groups.set(id, { key, category: r.category, description: String(r.description), n: 1 });
    }
    const rows = [...groups.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.category < b.category ? -1 : a.category > b.category ? 1 : 0));
    if (rows.length) {
      this.vectorizer = fitVectorizer(rows.map((r) => r.key), SPEC);
      this.entries = rows.map((r) => ({ ...r, vec: transformOne(r.key, this.vectorizer!) }));
    }
  }

  /** Up to k past (description, category, times used), most similar first. */
  similar(description: string, k = 8, minScore = 0.25): Example[] {
    if (!this.vectorizer) return [];
    const q = transformOne(cleanDescription(String(description)), this.vectorizer);
    const qv = new Map(q.idx.map((i, j) => [i, q.val[j]!]));
    const scored = this.entries.map((e, i) => {
      let dot = 0;
      e.vec.idx.forEach((ix, j) => {
        const w = qv.get(ix);
        if (w !== undefined) dot += w * e.vec.val[j]!;
      });
      return { i, score: dot };
    });
    scored.sort((a, b) => b.score - a.score || b.i - a.i);
    return scored.slice(0, k).filter((x) => x.score >= minScore).map(({ i }) => [this.entries[i]!.description, this.entries[i]!.category, this.entries[i]!.n]);
  }

  /** Most-used merchants per category, showing what each (personal) category means. */
  glossary(perCategory = 4): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    const byCat = new Map<string, Entry[]>();
    for (const e of this.entries) byCat.set(e.category, [...(byCat.get(e.category) ?? []), e]);
    for (const cat of [...byCat.keys()].sort()) {
      out[cat] = byCat.get(cat)!.sort((a, b) => b.n - a.n).slice(0, perCategory).map((e) => e.description);
    }
    return out;
  }
}
