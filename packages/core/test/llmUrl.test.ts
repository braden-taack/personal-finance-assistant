import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, createService, llm, migrate, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

let s: Storage;
let urls: string[];
beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: "2026-12-10" });
  urls = [];
});
const client = () => new llm.LlmClient(DEFAULT_CONFIG, async (url) => {
  urls.push(url);
  const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b, text: async () => "" });
  return url.includes("192.168.1.20") ? ok({ data: [{ id: "m", state: "loaded", type: "llm" }] }) : { ok: false, status: 500, json: async () => ({}), text: async () => "" };
});

describe("LM Studio address setting", () => {
  it("defaults to the configured address, and a saved address is used from then on (no restart)", async () => {
    const svc = createService(s, { llm: client(), today: () => "2026-12-10" });
    let st = await svc.settings();
    expect(st).toMatchObject({ llmUrl: "http://localhost:1234/v1", llmReachable: false });
    expect(urls.every((u) => u.startsWith("http://localhost:1234/"))).toBe(true);
    await svc.saveLlmSettings({ llmUrl: " http://192.168.1.20:1234/v1/ " });
    urls = [];
    st = await svc.settings();
    expect(st).toMatchObject({ llmUrl: "http://192.168.1.20:1234/v1", llmReachable: true }); // trimmed, trailing slash dropped
    expect(urls[0]).toBe("http://192.168.1.20:1234/api/v0/models");
    expect((await svc.assistantState()).model).toBe("m");
  });

  it("explains how to fix an unreachable localhost on a phone, validates, and can be reset", async () => {
    const svc = createService(s, { llm: client(), today: () => "2026-12-10" });
    expect((await svc.assistantState()).unavailable).toMatch(/localhost is the phone itself/);
    await svc.saveLlmSettings({ llmUrl: "http://10.0.0.9:1234/v1" });
    const msg = (await svc.assistantState()).unavailable!;
    expect(msg).toMatch(/isn't reachable at http:\/\/10\.0\.0\.9:1234\/v1/);
    expect(msg).not.toMatch(/phone itself/);
    await expect(svc.saveLlmSettings({ llmUrl: "ftp://x" })).rejects.toThrow(/http:\/\/ or https:\/\//);
    await expect(svc.saveLlmSettings({ llmUrl: "192.168.1.20:1234" })).rejects.toThrow(/http:\/\//);
    await svc.saveLlmSettings({ llmUrl: "" });
    expect((await svc.settings()).llmUrl).toBe("http://localhost:1234/v1");
  });
});
