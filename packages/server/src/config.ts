import { DEFAULT_CONFIG, type CoreConfig } from "@ft/core";

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

/**
 * CoreConfig from environment variables (same names as the Python app's config.py). Timeouts are given in seconds, as
 * before, and converted to milliseconds.
 */
export function loadCoreConfig(env: Record<string, string | undefined> = process.env): CoreConfig {
  const d = DEFAULT_CONFIG;
  return {
    llmBaseUrl: env.FT_LLM_URL || d.llmBaseUrl,
    llmModel: env.FT_LLM_MODEL || d.llmModel,
    llmParallel: Math.max(1, Math.trunc(num(env.FT_LLM_PARALLEL, d.llmParallel))),
    llmTimeoutMs: num(env.FT_LLM_TIMEOUT, d.llmTimeoutMs / 1000) * 1000,
    llmMaxTokens: num(env.FT_LLM_MAX_TOKENS, d.llmMaxTokens),
    agentMaxTokens: num(env.FT_AGENT_MAX_TOKENS, d.agentMaxTokens),
    agentMaxSteps: num(env.FT_AGENT_MAX_STEPS, d.agentMaxSteps),
    agentTimeoutMs: num(env.FT_AGENT_TIMEOUT, d.agentTimeoutMs / 1000) * 1000,
    mlThreshold: num(env.FT_ML_THRESHOLD, d.mlThreshold),
    llmThreshold: num(env.FT_LLM_THRESHOLD, d.llmThreshold),
    dupDateWindowDays: num(env.FT_DUP_WINDOW, d.dupDateWindowDays),
    dupDescSimilarity: num(env.FT_DUP_SIM, d.dupDescSimilarity),
    minTrainRows: d.minTrainRows,
  };
}
