import { DEFAULT_CONFIG, createService, llm, migrate, type FinanceService } from "@ft/core";
import { openExpoSqlite } from "../storage/expoSqliteStorage";
import { SecureStoreSecrets } from "../storage/secureStoreSecrets";

export async function createApi(): Promise<FinanceService> {
  const db = await openExpoSqlite();
  await migrate(db);
  // LM Studio on a phone needs a reachable address (e.g. over Tailscale); configurable in a later milestone.
  return createService(db, { cfg: DEFAULT_CONFIG, secrets: new SecureStoreSecrets(), llm: new llm.LlmClient(DEFAULT_CONFIG) });
}
