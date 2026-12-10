/** Compares the TypeScript TF-IDF + logistic regression with scikit-learn (fixture generated from classifier.py's pipeline). */
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/sklearn-parity.json";
import { categorize, cleanDescription } from "../src";

const { TextClassifier, transformOne, fitVectorizer } = categorize;
const spec = { word: { analyzer: "word", ngramRange: [1, 2] }, char: { analyzer: "char_wb", ngramRange: [3, 5] } } as const;

describe("TF-IDF parity with scikit-learn", () => {
  const docs = fixture.train.descriptions.map(cleanDescription);
  const word = fitVectorizer(docs, spec.word);
  const char = fitVectorizer(docs, spec.char);

  it("builds the same vocabularies", () => {
    expect(Object.keys(word.vocab).length).toBe(fixture.word_vocab_size);
    expect(Object.keys(char.vocab).length).toBe(fixture.char_vocab_size);
  });

  it.each([
    ["word", word, fixture.word_vec],
    ["char_wb", char, fixture.char_vec],
  ] as const)("%s vectors match term by term", (_name, v, expected) => {
    fixture.queries.forEach((q, qi) => {
      const x = transformOne(cleanDescription(q), v);
      const terms = Object.keys(v.vocab);
      const got = Object.fromEntries(x.idx.map((i, j) => [terms[i], x.val[j]!]));
      const want = expected[qi] as Record<string, number>;
      expect(Object.keys(got).sort()).toEqual(Object.keys(want).sort());
      for (const t of Object.keys(want)) expect(got[t]).toBeCloseTo(want[t]!, 9);
    });
  });
});

describe("logistic regression parity", () => {
  const clf = TextClassifier.fit(fixture.train.descriptions, fixture.train.categories, 500);

  it("has the same classes and picks the same category on every query", () => {
    expect([...clf.classes]).toEqual(fixture.classes);
    const preds = clf.predictSync(fixture.queries);
    preds.forEach(([cat], i) => {
      const p = fixture.proba[i]!;
      const best = fixture.classes[p.indexOf(Math.max(...p))];
      // "" has no features at all: both models fall back to the intercepts, which tie, so only compare real queries
      if (fixture.queries[i] !== "") expect(cat).toBe(best);
    });
  });

  it("gives probabilities close to scikit-learn's (confidence drives the 0.9 auto-accept threshold)", () => {
    const preds = clf.predictSync(fixture.queries);
    preds.forEach(([, conf], i) => {
      if (fixture.queries[i] === "") return;
      expect(Math.abs(conf - Math.max(...fixture.proba[i]!))).toBeLessThan(0.03);
    });
  });
});
