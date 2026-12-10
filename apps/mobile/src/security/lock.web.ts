import { apiBase } from "../api/createApi.web";
import { emitLocked } from "./lockBus";
import { getSession, setSession } from "./session";
import type { LockState } from "./lock";

async function post(path: string, body: object): Promise<{ token?: string }> {
  const res = await fetch(`${apiBase()}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(getSession() ? { "x-session": getSession()! } : {}) }, body: JSON.stringify(body) });
  const out = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!res.ok) throw new Error(out.error === "locked" ? "The app is locked." : (out.error ?? `Server answered ${res.status}`));
  return out;
}

export async function lockStatus(): Promise<LockState> {
  const res = await fetch(`${apiBase()}/api/lock/status`, { headers: getSession() ? { "x-session": getSession()! } : {} });
  if (!res.ok) throw new Error("Can't reach the local server. Start it with `npm run dev` (or `npm start`).");
  const s = (await res.json()) as { enabled: boolean; locked: boolean };
  return { ...s, kind: "passphrase" };
}
export async function unlock(passphrase = ""): Promise<void> {
  setSession((await post("/api/lock/unlock", { passphrase })).token ?? null);
}
export async function lockNow(): Promise<void> {
  await post("/api/lock/lock", {});
  setSession(null);
  emitLocked();
}
export async function setPassphrase(passphrase: string, current?: string): Promise<void> {
  setSession((await post("/api/lock/set", { passphrase, current: current ?? "" })).token ?? null);
}
export async function removePassphrase(current: string): Promise<void> {
  await post("/api/lock/clear", { current });
  setSession(null);
}
export async function setDeviceLock(): Promise<void> {
  throw new Error("The device lock is for the Android app. In the browser, use a passphrase.");
}
