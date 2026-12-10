/**
 * One-time import of a Python-era finance.db.
 *
 *   npm run import-legacy -w @ft/server -- <path/to/finance.db> [--target data/finance.db] [--replace]
 *
 * The source is never modified: it is copied (VACUUM INTO) to a temp file, which is migrated and then read.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importLegacyDb, migrate } from "@ft/core";
import { dbPathFromEnv, fromUserCwd, loadEnv } from "../env";
import { openDatabase } from "../openDatabase";
import { openNodeSqlite } from "../nodeSqliteStorage";

export async function runImport(sourcePath: string, targetPath: string, replace: boolean) {
  const src = fromUserCwd(sourcePath);
  const dst = fromUserCwd(targetPath);
  if (!existsSync(src)) throw new Error(`Source not found: ${src}`);
  if (src === dst) throw new Error("Source and target are the same file.");

  const tmp = mkdtempSync(join(tmpdir(), "ft-import-"));
  const copyPath = join(tmp, "source-copy.db");
  try {
    const original = openNodeSqlite(src, { readOnly: true });
    await original.exec(`VACUUM INTO '${copyPath.replace(/'/g, "''")}'`);
    await original.close();

    const source = openNodeSqlite(copyPath);
    const moved = await migrate(source);
    const target = await openDatabase(dst);
    try {
      const summary = await importLegacyDb(source, target, { replace });
      return { ...summary, sourceVersionBefore: moved.from, target: dst };
    } finally {
      await source.close();
      await target.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  loadEnv();
  const args = process.argv.slice(2);
  const replace = args.includes("--replace");
  const ti = args.indexOf("--target");
  const target = ti >= 0 ? args[ti + 1]! : dbPathFromEnv();
  const source = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--target");
  if (!source) {
    console.error("Usage: import-legacy <finance.db> [--target <file>] [--replace]");
    process.exit(2);
  }
  const out = await runImport(source, target, replace);
  console.log(`Imported into ${out.target} (source was at schema v${out.sourceVersionBefore}):`);
  console.table(out.copied);
  console.log("Verified in target:", out.verified);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
