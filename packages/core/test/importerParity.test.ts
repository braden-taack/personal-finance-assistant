/** Compares the TypeScript importer helpers with the Python originals on fixtures generated from the Python code. */
import { describe, expect, it } from "vitest";
import fixtures from "./fixtures/python-parity.json";
import { importer } from "../src";

const { parseFlexibleDate, parseMoney, descriptionSimilarity, sequenceRatio } = importer;

describe("parity with Python", () => {
  it("difflib SequenceMatcher ratio matches on every pair", () => {
    const bad = fixtures.similarity.filter((p) => Math.abs(sequenceRatio(p.a, p.b) - p.ratio) > 1e-12);
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it("description similarity (_sim) matches on every pair", () => {
    const bad = fixtures.similarity
      .map((p) => ({ ...p, ts: descriptionSimilarity(p.a, p.b) }))
      .filter((p) => Math.abs(p.ts - p.sim) > 1e-12);
    expect(bad.slice(0, 5)).toEqual([]);
    expect(fixtures.similarity.length).toBeGreaterThan(1500);
  });

  it("date parsing matches pandas on every case it can parse, and never parses what pandas rejects", () => {
    // pandas turns these into nonsense (year 1, or January 1st of a bare year); we reject them on purpose.
    const rejected = ["10/05", "2026"];
    const cases = fixtures.dates.filter((d) => !rejected.includes(d.raw));
    // fixtures were generated in 2026, and two-digit years are relative to the current year
    const wrong = cases.map((d) => ({ raw: d.raw, python: d.iso, ts: parseFlexibleDate(d.raw, 2026) })).filter((d) => d.python !== d.ts);
    expect(wrong).toEqual([]);
    for (const r of rejected) expect(parseFlexibleDate(r, 2026)).toBeNull();
  });

  it("money parsing matches", () => {
    // Deliberate difference: pandas reads "inf" as infinity; an infinite amount is never legitimate, so we reject it.
    const cases = fixtures.money.filter((m) => m.value !== "infinite");
    const wrong = cases.map((m) => ({ raw: m.raw, python: m.value, ts: parseMoney(m.raw) })).filter((m) => (m.python === null ? !Number.isNaN(m.ts) : m.ts !== m.python));
    expect(wrong).toEqual([]);
    expect(Number.isNaN(parseMoney("inf"))).toBe(true);
  });
});
