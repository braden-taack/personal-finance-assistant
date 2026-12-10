import { migrate, schemaVersion } from "@ft/core";
import { openExpoSqlite } from "./expoSqliteStorage";
import type { AppStatus } from "./status";

export async function loadStatus(): Promise<AppStatus> {
  const db = await openExpoSqlite();
  await migrate(db);
  return { mode: "device", schemaVersion: await schemaVersion(db) };
}
