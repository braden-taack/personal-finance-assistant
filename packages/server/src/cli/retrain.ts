/** Retrain the categorization model on your labeled transactions: npm run retrain -w @ft/server */
import { createService } from "@ft/core";
import { loadCoreConfig } from "../config";
import { dbPathFromEnv, loadEnv } from "../env";
import { openDatabase } from "../openDatabase";

loadEnv();
const db = await openDatabase(dbPathFromEnv());
const t0 = Date.now();
try {
  const m = await createService(db, { cfg: loadCoreConfig() }).retrain();
  console.log(`Trained on ${m.rows} rows across ${m.categories} categories in ${((Date.now() - t0) / 1000).toFixed(1)}s${m.cv_accuracy != null ? `; cross-validated accuracy ${(m.cv_accuracy * 100).toFixed(1)}%` : ""}.`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await db.close();
}
