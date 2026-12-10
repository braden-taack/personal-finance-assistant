import { beforeEach, describe, expect, it } from "vitest";
import { categorize, createService, insertTransactions, migrate, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const { MerchantMemory, ChainCategorizer, DecisionModelEngine, buildEngine, evaluateEngines, loadCategorizerSettings, noClassifier } = categorize;
const TODAY = "2026-10-15";
let s: Storage;
beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: TODAY });
});

const hist = (n: number, description: string, category: string) => Array.from({ length: n }, () => ({ description, category }));

describe("MerchantMemory", () => {
  it("matches the cleaned merchant and discounts small samples", async () => {
    const m = new MerchantMemory([...hist(1, "NETFLIX.COM 123", "Entertainment"), ...hist(5, "KROGER #44", "Groceries"), ...hist(10, "SHELL 9", "Gas"), ...hist(3, "COSTCO 1", "Groceries"), ...hist(1, "COSTCO 2", "Gas")]);
    const [one, five, ten, mixed, none] = await m.predict(["NETFLIX.COM 999", "kroger #1", "SHELL 77", "Costco 5", "ZZZ"]);
    expect(one![0]).toBe("Entertainment");
    expect(one![1]).toBeCloseTo(0.667, 2); // a single past label never auto-accepts at 0.90
    expect(five![1]).toBeCloseTo(0.909, 2);
    expect(ten![1]).toBeCloseTo(0.952, 2);
    expect(mixed![0]).toBe("Groceries"); // 3 of 4 past labels
    expect(mixed![1]).toBeCloseTo(0.75 * (4 / 4.5), 3);
    expect(none).toEqual(["", 0]);
    expect(m.size).toBe(4);
  });
  it("ignores rows without a description or category", () => {
    expect(new MerchantMemory([{ description: null, category: "Gas" }, { description: "###", category: "Gas" }, { description: "X", category: null }]).size).toBe(0);
  });
});

describe("ChainCategorizer", () => {
  const fixed = (answers: Record<string, [string, number]>): categorize.Categorizer => ({ predict: async (d) => d.map((x) => answers[x] ?? ["", 0]) });
  it("the first confident engine settles a row; later engines only see what is left", async () => {
    const seen: string[][] = [];
    const first = fixed({ a: ["A1", 0.95], b: ["B1", 0.5] });
    const second: categorize.Categorizer = { predict: async (d) => (seen.push([...d]), d.map((x): [string, number] => (x === "b" ? ["B2", 0.7] : ["", 0]))) };
    const out = await new ChainCategorizer([first, second], 0.9).predict(["a", "b", "c"]);
    expect(seen).toEqual([["b", "c"]]);
    expect(out).toEqual([["A1", 0.95], ["B2", 0.7], ["", 0]]); // b: the most confident guess is kept for review
  });
  it("keeps the best unconfident guess across engines", async () => {
    const out = await new ChainCategorizer([fixed({ x: ["P", 0.6] }), fixed({ x: ["Q", 0.4] })], 0.9).predict(["x"]);
    expect(out).toEqual([["P", 0.6]]);
  });
});

describe("DecisionModelEngine", () => {
  const labels = ["Groceries", "Gas"];
  const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body, text: async () => "" });
  it("reads both response shapes, normalizes loose scores, ignores unknown labels and sends text + labels", async () => {
    const sent: Array<{ text: string; labels: string[] }> = [];
    const answers = [{ probabilities: { Groceries: 0.8, Gas: 0.2, Other: 9 } }, { results: [{ label: "Gas", probability: 0.7 }] }, { probabilities: { Groceries: 30, Gas: 10 } }];
    const e = new DecisionModelEngine({ url: "http://x/classify", labels, workers: 1, fetchFn: async (_u, init) => (sent.push(JSON.parse(init!.body!)), reply(answers.shift())) });
    const out = await e.predict(["a", "b", "c"]);
    expect(out[0]).toEqual(["Groceries", 0.8]);
    expect(out[1]).toEqual(["Gas", 0.7]);
    expect(out[2]![0]).toBe("Groceries");
    expect(out[2]![1]).toBeCloseTo(0.75, 5); // 30 / (30 + 10)
    expect(sent[0]).toEqual({ text: "a", labels });
  });
  it("falls through to no opinion on errors, junk and timeouts", async () => {
    const mk = (f: ConstructorParameters<typeof DecisionModelEngine>[0]["fetchFn"]) => new DecisionModelEngine({ url: "http://x", labels, fetchFn: f });
    expect(await mk(async () => reply({}, false)).predict(["a"])).toEqual([["", 0]]);
    expect(await mk(async () => { throw new Error("down"); }).predict(["a"])).toEqual([["", 0]]);
    expect(await mk(async () => reply({ probabilities: { Nope: 1 } })).predict(["a"])).toEqual([["", 0]]);
    expect(await mk(async () => reply({ probabilities: { Gas: "x" } })).predict(["a"])).toEqual([["", 0]]);
  });
});

describe("engine settings", () => {
  it("default to the text model; the decision model is built only when enabled with a URL", async () => {
    let calls = 0;
    const fetchFn = async () => (calls++, { ok: true, status: 200, json: async () => ({ probabilities: { Gas: 0.99 } }), text: async () => "" });
    const base = await loadCategorizerSettings(s);
    expect(base).toEqual({ engine: "logreg", threshold: 0.9, decisionUrl: "", decisionEnabled: false });
    expect(await buildEngine(s, base)).toBe(noClassifier);
    const wantsDecision = { ...base, engine: "decision+logreg" as const, decisionUrl: "http://x" };
    await (await buildEngine(s, wantsDecision, fetchFn)).predict(["SHELL"]);
    expect(calls).toBe(0); // not opted in: nothing is sent anywhere
    await (await buildEngine(s, { ...wantsDecision, decisionEnabled: true }, fetchFn)).predict(["SHELL"]);
    expect(calls).toBe(1);
  });

  it("the service validates and saves settings", async () => {
    const svc = createService(s, { today: () => TODAY });
    await svc.saveCategorizerSettings({ engine: "merchant+logreg", threshold: 0.8, decisionUrl: " http://localhost:9000/x ", decisionEnabled: true });
    expect(await svc.categorizerSettings()).toMatchObject({ engine: "merchant+logreg", threshold: 0.8, decisionUrl: "http://localhost:9000/x", decisionEnabled: true });
    await expect(svc.saveCategorizerSettings({ engine: "magic" as never })).rejects.toThrow(/Unknown engine/);
    await expect(svc.saveCategorizerSettings({ threshold: 1.5 })).rejects.toThrow(/between 0 and 1/);
    await expect(svc.saveCategorizerSettings({ decisionUrl: "ftp://x" })).rejects.toThrow(/http/);
    expect((await svc.categorizerSettings()).engines.map((e) => e.id)).toEqual(["logreg", "merchant+logreg", "decision+logreg"]);
  });

  it("import uses the chosen engine and threshold: merchant memory settles a well-known merchant the text model alone doesn't", async () => {
    const rows = [...hist(8, "BLUE BOTTLE COFFEE", "Restaurants"), ...hist(8, "KROGER 55", "Groceries"), ...hist(8, "SHELL OIL", "Gas")]
      .map((r, i) => ({ date: `2026-0${(i % 9) + 1}-05`, bank: "AMEX", description: r.description, amount: 10, category: r.category, cat_source: "manual" }));
    await insertTransactions(s, rows, "h");
    const svc = createService(s, { today: () => TODAY });
    await svc.retrain();
    await svc.saveCategorizerSettings({ engine: "merchant+logreg", threshold: 0.9 });
    const preview = await svc.importPreview({ csvText: "Date,Description,Amount\n2026-10-01,BLUE BOTTLE COFFEE,5.00\n", bank: "AMEX", mapping: { date: "Date", description: "Description", amount: "Amount" }, chargesNegative: false, remember: false });
    const res = await svc.importCommit({ rows: preview, decisions: [{ index: 0, action: "import" }], useLlm: false });
    expect(res).toMatchObject({ imported: 1, needsReview: 0, sources: { ml: 1 } });
  });
});

describe("evaluateEngines", () => {
  const data = [["WHOLE FOODS", "Groceries"], ["TRADER JOES", "Groceries"], ["KROGER", "Groceries"], ["SHELL OIL", "Gas"], ["EXXON", "Gas"], ["BP GAS", "Gas"]]
    .flatMap(([d, c]) => Array.from({ length: 10 }, (_, i) => ({ description: `${d} ${i}`, category: c! })));
  it("scores every engine on held-out rows, and the decision model only when supplied", async () => {
    const scores = await evaluateEngines(data, { threshold: 0.9 });
    expect(scores.map((x) => x.engine)).toEqual(["logreg", "merchant+logreg"]);
    for (const x of scores) {
      expect(x.rows).toBe(12);
      expect(x.accuracy).toBeGreaterThan(0.8);
      expect(x.autoAcceptRate).toBeGreaterThanOrEqual(0);
    }
    const withDecision = await evaluateEngines(data, { threshold: 0.9, decision: { predict: async (d) => d.map((): [string, number] => ["Gas", 0.99]) }, sample: 4 });
    const dm = withDecision.find((x) => x.engine === "decision+logreg")!;
    expect(dm.rows).toBe(4);
    expect(dm.autoAcceptAccuracy).not.toBeNull();
    await expect(evaluateEngines(data.filter((r) => r.category === "Gas"), { threshold: 0.9 })).rejects.toThrow(/at least two categories/);
  });
  it("the service refuses with too little history and explains", async () => {
    const svc = createService(s, { today: () => TODAY });
    await expect(svc.evaluateCategorizers()).rejects.toThrow(/Need at least 20 labeled rows/);
  });
});

describe("secrets", () => {
  it("the decision-model key comes from the secret store, is sent as a bearer token, and is never returned", async () => {
    const { MemorySecretStore } = await import("../src");
    const secrets = new MemorySecretStore();
    let auth: string | undefined;
    const fetchFn = async (_u: string, init?: { headers?: Record<string, string> }) => ((auth = init?.headers?.authorization), { ok: true, status: 200, json: async () => ({ probabilities: { Gas: 0.9 } }), text: async () => "" });
    const svc = createService(s, { today: () => TODAY, secrets, fetchFn });
    expect(await svc.secretStatus()).toEqual({ available: true, set: { decision_api_key: false, plaid_client_id: false, plaid_secret: false } });
    await svc.saveSecret("decision_api_key", "  sk-test-123 ");
    expect((await svc.secretStatus()).set.decision_api_key).toBe(true);
    expect(JSON.stringify(await svc.secretStatus())).not.toContain("sk-test");
    expect(JSON.stringify(await svc.settings())).not.toContain("sk-test");
    expect(await secrets.get("decision_api_key")).toBe("sk-test-123");
    // the engine uses it
    await svc.saveCategorizerSettings({ engine: "decision+logreg", decisionUrl: "http://x", decisionEnabled: true });
    await insertTransactions(s, [{ date: "2026-10-01", description: "SHELL 1", amount: 5, category: "Gas", cat_source: "manual" }], "h");
    const p = await svc.importPreview({ csvText: "Date,Description,Amount\n2026-10-02,SHELL 2,6\n", bank: "AMEX", mapping: { date: "Date", description: "Description", amount: "Amount" }, chargesNegative: false, remember: false });
    await svc.importCommit({ rows: p, decisions: [{ index: 0, action: "import" }], useLlm: false });
    expect(auth).toBe("Bearer sk-test-123");
    await svc.clearSecret("decision_api_key");
    expect((await svc.secretStatus()).set.decision_api_key).toBe(false);
    await expect(svc.saveSecret("bogus", "x")).rejects.toThrow(/Unknown secret/);
    await expect(svc.saveSecret("decision_api_key", "  ")).rejects.toThrow(/Enter a value/);
    await expect(createService(s, {}).saveSecret("decision_api_key", "x")).rejects.toThrow(/isn't available/);
  });
});
