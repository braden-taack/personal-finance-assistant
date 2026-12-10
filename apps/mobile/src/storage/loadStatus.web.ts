import type { AppStatus } from "./status";

/** Base URL of the local Node server. The web build never touches expo-sqlite (its web support is alpha). */
export const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "http://127.0.0.1:8787";

export async function loadStatus(): Promise<AppStatus> {
  const res = await fetch(`${API_URL}/api/health`);
  if (!res.ok) throw new Error(`Server answered ${res.status}`);
  const body = (await res.json()) as { schemaVersion: number };
  return { mode: "server", schemaVersion: body.schemaVersion };
}
