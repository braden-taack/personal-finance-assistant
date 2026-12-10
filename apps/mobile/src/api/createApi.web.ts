import type { FinanceService } from "@ft/core";
import { emitLocked } from "../security/lockBus";
import { getSession } from "../security/session";

/** The server the web build talks to. Served by the server itself it is same-origin; under `expo start` it is :8787. */
export function apiBase(): string {
  if (process.env.EXPO_PUBLIC_API_URL) return process.env.EXPO_PUBLIC_API_URL;
  if (typeof location !== "undefined" && location.port !== "8081" && location.port !== "19006") return location.origin;
  return "http://127.0.0.1:8787";
}

async function rpc(method: string, args: unknown[]): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/api/rpc`, { method: "POST", headers: { "content-type": "application/json", ...(getSession() ? { "x-session": getSession()! } : {}) }, body: JSON.stringify({ method, args }) });
  } catch {
    throw new Error("Can't reach the local server. Start it with `npm run dev` (or `npm run server`).");
  }
  const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string };
  if (res.status === 401 && body.error === "locked") {
    emitLocked();
    throw new Error("The app is locked.");
  }
  if (!res.ok) throw new Error(body.error ?? `Server answered ${res.status}`);
  return body.result;
}

/** Every FinanceService method becomes an RPC call. */
export async function createApi(): Promise<FinanceService> {
  return new Proxy({} as FinanceService, {
    // `then` must stay undefined or `await createApi()` would treat the proxy as a promise and call it
    get: (_t, method) => (typeof method !== "string" || method === "then" ? undefined : (...args: unknown[]) => rpc(method, args)),
  });
}
