import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, llm } from "../src";

const { LlmClient, LLMError, buildPrompt, extractJson, resolveModel } = llm;
type Fetch = ConstructorParameters<typeof LlmClient>[1];

const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
const chat = (content: string) => reply({ choices: [{ message: { role: "assistant", content } }] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("resolveModel (smoke test 8b)", () => {
  const offered = [{ id: "qwen/qwen3.8-27b", loaded: true }, { id: "nvidia/nemotron-3-nano-4b", loaded: false }];
  it("uses the default when offered, else the loaded model, else the first; null when offline", () => {
    expect(DEFAULT_CONFIG.llmModel).toBe("nvidia/nemotron-3-nano-4b");
    expect(DEFAULT_CONFIG.llmParallel).toBe(4);
    expect(resolveModel(null, offered)).toBe("nvidia/nemotron-3-nano-4b");
    expect(resolveModel(null, offered.slice(0, 1))).toBe("qwen/qwen3.8-27b");
    expect(resolveModel("gone/model", [{ id: "a", loaded: false }, { id: "b", loaded: true }])).toBe("b");
    expect(resolveModel("gone/model", [{ id: "a", loaded: false }, { id: "c", loaded: null }])).toBe("a");
    expect(resolveModel(null, [])).toBeNull();
  });
});

describe("extractJson", () => {
  it("reads the first object, ignoring <think> blocks and surrounding text", () => {
    expect(extractJson('<think>maybe {"category": "x"}</think>\nSure: {"category": "Gas", "confidence": 0.9} done')).toEqual({ category: "Gas", confidence: 0.9 });
    expect(extractJson("no json here")).toBeNull();
    expect(extractJson("{not json}")).toBeNull();
    expect(extractJson("[1,2]")).toBeNull();
  });
});

describe("buildPrompt (smoke test 8c)", () => {
  const cats = ["Groceries", "Gas"];
  it("plain prompt without context; context prompt with examples and glossary", () => {
    const [sys0, user0] = buildPrompt("X", 1, ["Gas"]);
    expect(sys0).toContain("Set confidence low");
    expect(user0).not.toContain("Most similar");
    expect(user0).toContain('Categories: ["Gas"]');
    expect(user0).toContain("Amount: 1.00");

    const [system, user] = buildPrompt("WHOLE FOODS #555", 12, cats, "Groceries", [["WHOLE FOODS #1", "Groceries", 3]], { Groceries: ["WHOLE FOODS #1"], Gas: [] });
    expect(system).toContain("follow how they used them");
    expect(user).toContain("-> Groceries");
    expect(user).toContain("- Groceries: WHOLE FOODS #1");
    expect(user).toContain("- Gas: ");
    expect(user).toContain("unsure guess was 'Groceries'");
  });
});

describe("LlmClient", () => {
  const cats = ["Groceries", "Golf"];

  it("listModels prefers LM Studio's load-state endpoint, skips embeddings, and lists loaded models first", async () => {
    const urls: string[] = [];
    const c = new LlmClient(DEFAULT_CONFIG, async (url) => {
      urls.push(url);
      return reply({ data: [{ id: "a", state: "not-loaded", type: "llm" }, { id: "text-embedding-x", type: "embeddings" }, { id: "b", state: "loaded", type: "llm" }] });
    });
    expect(await c.listModels()).toEqual([{ id: "b", loaded: true }, { id: "a", loaded: false }]);
    expect(urls).toEqual(["http://localhost:1234/api/v0/models"]);
  });

  it("falls back to /v1/models (loaded unknown) and returns [] when unreachable", async () => {
    const c = new LlmClient(DEFAULT_CONFIG, async (url) => (url.includes("/api/v0/") ? reply({}, 404) : reply({ data: [{ id: "m1" }, { id: "nomic-embed-text" }] })));
    expect(await c.listModels()).toEqual([{ id: "m1", loaded: null }]);
    expect(await c.resolveModel(null)).toBe("m1");
    const down = new LlmClient(DEFAULT_CONFIG, async () => { throw new Error("ECONNREFUSED"); });
    expect(await down.listModels()).toEqual([]);
    expect(await down.resolveModel(null)).toBeNull();
    expect(await down.isAvailable()).toBe(false);
    expect(await c.isAvailable()).toBe(true);
  });

  it("categorize returns an on-list category with clamped confidence, matching case-insensitively", async () => {
    let sent: { model: string; temperature: number; max_tokens: number; messages: Array<{ role: string }> } | undefined;
    const c = new LlmClient(DEFAULT_CONFIG, async (_u, init) => {
      sent = JSON.parse(init!.body!);
      return chat('<think>hmm</think>{"category": "golf", "confidence": 7}');
    });
    expect(await c.categorize("TOPGOLF", 20, cats, { model: "m" })).toEqual(["Golf", 1]);
    expect(sent).toMatchObject({ model: "m", temperature: 0, max_tokens: 1024 });
    expect(sent!.messages.map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("categorize falls through to ['', 0] on off-list answers, junk, HTTP errors and network errors", async () => {
    const mk = (f: Fetch) => new LlmClient(DEFAULT_CONFIG, f);
    expect(await mk(async () => chat('{"category": "Vacations", "confidence": 0.9}')).categorize("x", 1, cats)).toEqual(["", 0]);
    expect(await mk(async () => chat("I cannot decide")).categorize("x", 1, cats)).toEqual(["", 0]);
    expect(await mk(async () => reply({}, 500)).categorize("x", 1, cats)).toEqual(["", 0]);
    expect(await mk(async () => { throw new Error("down"); }).categorize("x", 1, cats)).toEqual(["", 0]);
    expect(await mk(async () => reply({ choices: [] })).categorize("x", 1, cats)).toEqual(["", 0]);
    expect(await mk(async () => chat('{"category": "Golf", "confidence": "abc"}')).categorize("x", 1, cats)).toEqual(["Golf", 0]);
  });

  it("categorizeMany really runs requests concurrently, capped at the worker count, and keeps input order", async () => {
    let active = 0;
    let peak = 0;
    const c = new LlmClient(DEFAULT_CONFIG, async (_u, init) => {
      const text = JSON.parse(init!.body!).messages[1].content as string;
      active++;
      peak = Math.max(peak, active);
      await sleep(30);
      active--;
      return chat(text.includes("GOLF") ? '{"category": "Golf", "confidence": 0.9}' : '{"category": "Groceries", "confidence": 0.4}');
    });
    const items = Array.from({ length: 10 }, (_, i) => ({ description: `ROW ${i}${i % 3 === 0 ? " GOLF" : ""}`, amount: 1 }));
    const t = Date.now();
    const res = await c.categorizeMany(items, cats, { workers: 4 });
    expect(peak).toBe(4);
    expect(Date.now() - t).toBeLessThan(30 * 10 * 0.75); // clearly faster than sequential
    expect(res.map((r) => r[0])).toEqual(items.map((_, i) => (i % 3 === 0 ? "Golf" : "Groceries")));
    expect(await c.categorizeMany([], cats)).toEqual([]);
  });

  it("chat sends tools, and throws LLMError on HTTP and network failures", async () => {
    let body: Record<string, unknown> = {};
    const ok = new LlmClient(DEFAULT_CONFIG, async (_u, init) => {
      body = JSON.parse(init!.body!);
      return reply({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "1" }] } }] });
    });
    const msg = await ok.chat([{ role: "user", content: "hi" }], { tools: [{ type: "function" }], model: "m" });
    expect(msg.tool_calls).toHaveLength(1);
    expect(body).toMatchObject({ model: "m", temperature: 0, max_tokens: 4096, tools: [{ type: "function" }] });
    await expect(new LlmClient(DEFAULT_CONFIG, async () => reply({ error: "bad" }, 400)).chat([])).rejects.toThrow(/returned 400/);
    await expect(new LlmClient(DEFAULT_CONFIG, async () => { throw new Error("nope"); }).chat([])).rejects.toBeInstanceOf(LLMError);
  });
});
