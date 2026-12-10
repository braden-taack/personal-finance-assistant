import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@ft/core";
import { loadCoreConfig } from "../src/config";

describe("loadCoreConfig", () => {
  it("defaults to the Python app's values", () => {
    expect(loadCoreConfig({})).toEqual(DEFAULT_CONFIG);
  });
  it("reads the same FT_* variables as config.py, converting seconds to ms and ignoring junk", () => {
    const c = loadCoreConfig({ FT_LLM_URL: "http://x:1/v1", FT_LLM_MODEL: "m", FT_LLM_PARALLEL: "0", FT_LLM_TIMEOUT: "5", FT_ML_THRESHOLD: "0.8", FT_DUP_WINDOW: "3", FT_DUP_SIM: "abc", FT_LLM_THRESHOLD: "" });
    expect(c).toMatchObject({ llmBaseUrl: "http://x:1/v1", llmModel: "m", llmParallel: 1, llmTimeoutMs: 5000, mlThreshold: 0.8, dupDateWindowDays: 3, dupDescSimilarity: 0.6, llmThreshold: 1.01 });
  });
});
