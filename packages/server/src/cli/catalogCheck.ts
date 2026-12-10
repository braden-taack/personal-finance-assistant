/**
 * Check the product catalog.
 *
 *   npm run catalog:check -w @ft/server               shape and links only (also part of the tests)
 *   npm run catalog:check -w @ft/server -- --fresh    also fail when an entry is older than staleAfterDays
 *
 * The weekly workflow runs it with --fresh and opens an issue when it fails, which is the reminder to refresh the data
 * (see catalog/REFRESH.md).
 */
import { catalog } from "@ft/core";

const fresh = process.argv.includes("--fresh");
const today = process.env.FT_TODAY ?? new Date().toISOString().slice(0, 10); // FT_TODAY is for tests
const problems = catalog.validateCatalog(catalog.CATALOG);
for (const p of problems) console.error(`invalid: ${p}`);
const status = catalog.catalogStatus(today, catalog.CATALOG);
console.log(`${status.entries} entries, oldest as of ${status.oldest_as_of}, newest ${status.newest_as_of}; limit ${status.stale_after_days} days`);
if (status.stale.length) {
  console.log(`STALE (${status.stale.length}):`);
  for (const e of catalog.catalogView(today)) if (e.stale) console.log(`  ${e.id}: as of ${e.asOf} (${e.age_days} days) ${e.source}`);
}
process.exit(problems.length || (fresh && status.stale.length) ? 1 : 0);
