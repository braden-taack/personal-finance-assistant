/** Ported from smoke_test.py sections 3 (training), 4 (savings rules), 8b/8c (LLM context, threshold) and 9 (retrain). */
import { beforeEach, describe, expect, it } from "vitest";
import {
  categorize, DEFAULT_CONFIG, fetchLabeled, fetchReviewQueue, insertTransactions, llm, migrate, setCategory, setSetting,
  type Storage,
} from "../src";
import { createMemoryStorage } from "../src/testing";

const { TextClassifier, trainClassifier, loadClassifier, categorizeRows, ExampleIndex, noClassifier } = categorize;
const { LlmClient } = llm;
let s: Storage;
beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: "2026-10-15" });
});

const DATA: Record<string, string[]> = {
  Groceries: ["WHOLE FOODS #123", "TRADER JOES 552", "KROGER 0932", "SAFEWAY STORE 12", "ALDI 889"],
  Restaurants: ["CHIPOTLE 2231", "PANERA BREAD 44", "OLIVE GARDEN 18", "CHEESECAKE FACTORY", "NOODLES & CO"],
  Gas: ["SHELL OIL 5521", "EXXON 9981", "BP GAS 1123", "SPEEDWAY 0042", "MARATHON PETRO"],
  Phone: ["VERIZON WIRELESS", "TMOBILE AUTOPAY BILL", "ATT MOBILITY", "MINT MOBILE", "VISIBLE WIRELESS"],
};
async function seed() {
  const rows = Object.entries(DATA).flatMap(([category, names], i) =>
    [...names, ...names].map((description, j) => ({ date: `2025-0${1 + (j % 9)}-1${i + 1}`, bank: "AMEX", description, amount: 10 + j + i, category, cat_source: "import", cat_confidence: 1 })));
  await insertTransactions(s, rows, "seed");
}

describe("training (smoke test section 3 and 9)", () => {
  it("refuses with too little data, then trains, saves, reloads and predicts", async () => {
    await expect(trainClassifier(s)).rejects.toThrow(/Need at least 20 labeled rows/);
    await seed();
    const m = await trainClassifier(s);
    expect(m).toMatchObject({ rows: 40, categories: 4, classes: ["Gas", "Groceries", "Phone", "Restaurants"] });
    // cross-validation on this toy set holds out whole merchants (each appears twice, back to back), so only check it is a rate
    expect(m.cv_accuracy).toBeGreaterThanOrEqual(0);
    expect(m.cv_accuracy).toBeLessThanOrEqual(1);
    const clf = (await loadClassifier(s))!;
    const preds = await clf.predict(["WHOLE FOODS #555", "SHELL OIL 7788"]);
    expect(preds.map((p) => p[0])).toEqual(["Groceries", "Gas"]);
    expect(preds[0]![1]).toBeGreaterThan(0.5);
    expect(await noClassifier.predict(["x"])).toEqual([["", 0]]);
  });

  it("ignores inactive categories and a model JSON round-trip keeps predictions identical", async () => {
    await seed();
    await s.run("UPDATE transactions SET category='Gone' WHERE category='Phone'"); // not an active category any more
    expect((await trainClassifier(s)).classes).toEqual(["Gas", "Groceries", "Restaurants"]);
    const a = (await loadClassifier(s))!;
    const b = TextClassifier.fromJSON(a.toJSON());
    expect(b.predictSync(["CHIPOTLE 99"])).toEqual(a.predictSync(["CHIPOTLE 99"]));
    expect(() => TextClassifier.fromJSON('{"v":2}')).toThrow(/Unknown classifier format/);
  });

  it("a manual label from the review queue is picked up by the next training run", async () => {
    await seed();
    await insertTransactions(s, [{ date: "2026-10-01", description: "QQQ MYSTERY", amount: 5, category: "Gas", cat_source: "llm", needs_review: 1 }], "b");
    expect((await fetchLabeled(s)).map((r) => r.description)).not.toContain("QQQ MYSTERY");
    const q = (await fetchReviewQueue(s))[0]!;
    await setCategory(s, q.id, "Phone");
    expect((await trainClassifier(s)).rows).toBe(41);
  });
});

describe("ExampleIndex (smoke test 8c)", () => {
  it("finds similar past transactions ignoring store numbers, and builds a glossary", async () => {
    await seed();
    const index = new ExampleIndex(await fetchLabeled(s));
    const near = index.similar("WHOLE FOODS #555");
    expect(near[0]![1]).toBe("Groceries");
    expect(near[0]![0].startsWith("WHOLE FOODS")).toBe(true);
    expect(near[0]![2]).toBe(2); // used twice
    expect(index.similar("")).toEqual([]);
    expect(index.similar("ZZZZ QQQQ")).toEqual([]);
    const g = index.glossary();
    expect(Object.keys(g)).toContain("Groceries");
    expect(g.Gas!.length).toBeLessThanOrEqual(4);
    expect(new ExampleIndex([]).similar("x")).toEqual([]);
    expect(new ExampleIndex([{ description: null, category: "Gas" }, { description: "###", category: "Gas" }]).glossary()).toEqual({});
  });
});

/** An LLM server whose answers and load state are scripted per description. */
function scriptedLlm(answer: (description: string) => string, onRequest?: (user: string) => void) {
  const models = [{ id: "fake/model", state: "loaded", type: "llm" }];
  return new LlmClient(DEFAULT_CONFIG, async (url, init) => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
    if (url.endsWith("/api/v0/models")) return ok({ data: models });
    const user = JSON.parse(init!.body!).messages[1].content as string;
    onRequest?.(user);
    const description = /Transaction to categorize: (.*)\n/.exec(user)![1]!;
    return ok({ choices: [{ message: { content: answer(description) } }] });
  });
}

describe("categorizeRows cascade", () => {
  const row = (description: string, amount = 20, category: string | null = null) => ({ description, amount, category });

  it("keeps known categories as 'import' and maps savings transfers by rule; only the rest reaches the LLM (smoke test 4)", async () => {
    const llmCalls: string[] = [];
    const { rows, llmModel } = await categorizeRows(s, [row("anything", 5, "Rent"), row("Investing Transfer", 1000), row("SAVINGS TRANSFER", 500), row("  ", 1, "  ")], {
      llm: scriptedLlm(() => '{"category":"Rent","confidence":1}', (u) => llmCalls.push(u)),
    });
    expect(rows.map((r) => [r.category, r.cat_source, r.cat_confidence, r.needs_review])).toEqual([
      ["Rent", "import", 1, 0], ["Investing", "rule", 1, 0], ["Savings", "rule", 1, 0],
      ["Rent", "llm", 1, 1], // blank category: no ML model, so the LLM answers, but its answer only pre-fills the review queue
    ]);
    expect(llmModel).toBe("fake/model");
    expect(llmCalls).toHaveLength(1); // the first three rows never reached the LLM
  });

  it("auto-accepts a confident ML guess, and sends the rest through the LLM into the review queue (never auto-accepted)", async () => {
    await seed();
    await trainClassifier(s);
    const ml = (await loadClassifier(s))!;
    const llmCalls: string[] = [];
    const { rows, llmModel } = await categorizeRows(s, [row("WHOLE FOODS #777"), row("QQQ MYSTERY GOLF 1"), row("QQQ MYSTERY GOLF 2")], {
      ml, llm: scriptedLlm((d) => (d.includes("GOLF") ? '{"category": "Gas", "confidence": 0.99}' : "{}"), (u) => llmCalls.push(u)),
    });
    expect(llmModel).toBe("fake/model");
    expect(rows[0]).toMatchObject({ category: "Groceries", cat_source: "ml", needs_review: 0 });
    expect(rows[0]!.cat_confidence).toBeGreaterThanOrEqual(DEFAULT_CONFIG.mlThreshold);
    expect(rows[1]).toMatchObject({ category: "Gas", cat_source: "llm", cat_confidence: 0.99, needs_review: 1 }); // threshold > 1: never auto-accepts
    expect(rows[2]).toMatchObject({ category: "Gas", cat_source: "llm", needs_review: 1 });
    expect(llmCalls).toHaveLength(2); // the ML-accepted row never reached the LLM
  });

  it("falls back to the ML guess (pre-filled, needs review) when the LLM is off or silent, and to blank when there is no guess", async () => {
    await seed();
    await trainClassifier(s);
    const ml = (await loadClassifier(s))!;
    const unsure = "SHELL AND PANERA 1"; // ambiguous: ML below the threshold
    const off = await categorizeRows(s, [row(unsure)], { ml, useLlm: false, llm: scriptedLlm(() => "{}") });
    expect(off.rows[0]!.needs_review).toBe(1);
    expect(off.rows[0]!.cat_source).toBe("ml");
    expect(off.rows[0]!.cat_confidence).toBeLessThan(DEFAULT_CONFIG.mlThreshold);
    expect(off.llmModel).toBeNull();
    const none = await categorizeRows(s, [row("QQQ")], { useLlm: false });
    expect(none.rows[0]).toMatchObject({ category: null, cat_source: null, cat_confidence: null, needs_review: 1 });
  });

  it("uses the model and parallelism chosen in the app, and passes my history to the LLM (smoke tests 8b, 8c)", async () => {
    await seed();
    await setSetting(s, "llm_parallel", 2);
    await setSetting(s, "llm_model", "picked/in-ui");
    const seen: string[] = [];
    let active = 0;
    let peak = 0;
    const models: Array<{ id: string; state: string; type: string }> = [{ id: "picked/in-ui", state: "not-loaded", type: "llm" }, { id: "other", state: "loaded", type: "llm" }];
    let chatModel = "";
    const client = new LlmClient(DEFAULT_CONFIG, async (url, init) => {
      const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b, text: async () => "" });
      if (url.endsWith("/api/v0/models")) return ok({ data: models });
      const body = JSON.parse(init!.body!);
      chatModel = body.model;
      seen.push(body.messages[1].content);
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return ok({ choices: [{ message: { content: '{"category": "Groceries", "confidence": 0.9}' } }] });
    });
    const rows = Array.from({ length: 6 }, (_, i) => row(`QQQ WHOLE FOODS 77${i}`));
    const { llmModel } = await categorizeRows(s, rows, { llm: client });
    expect(llmModel).toBe("picked/in-ui");
    expect(chatModel).toBe("picked/in-ui");
    expect(peak).toBe(2); // the setting overrides the default of 4
    expect(seen[0]).toContain("-> Groceries"); // similar past transactions
    expect(seen[0]).toContain("- Groceries: "); // glossary
  });
});
