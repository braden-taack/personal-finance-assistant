import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createService, migrate, type Storage } from "@ft/core";
import { AppLock } from "../src/appLock";
import { openNodeSqlite } from "../src/nodeSqliteStorage";
import { createApp } from "../src/server";
import { LockedError, Vault } from "../src/vault";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "ft-sec-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Vault", () => {
  it("stores secrets encrypted, in a private file, and survives a restart", async () => {
    const v = new Vault(dir);
    expect(await v.names()).toEqual([]);
    await v.set("plaid_secret", "super-secret-value");
    await v.set("decision_api_key", "sk-abc");
    expect(await v.names()).toEqual(["decision_api_key", "plaid_secret"]);
    const onDisk = readFileSync(join(dir, "secrets.enc"), "utf8");
    expect(onDisk).not.toContain("super-secret-value");
    expect(onDisk).not.toContain("plaid_secret");
    expect((statSync(join(dir, "secrets.enc")).mode & 0o777).toString(8)).toBe("600");
    expect((statSync(join(dir, ".secret-key")).mode & 0o777).toString(8)).toBe("600");
    expect(await new Vault(dir).get("plaid_secret")).toBe("super-secret-value");
    await v.delete("plaid_secret");
    expect(await new Vault(dir).get("plaid_secret")).toBeNull();
  });

  it("detects tampering with the file", async () => {
    const v = new Vault(dir);
    await v.set("a", "b");
    const f = JSON.parse(readFileSync(join(dir, "secrets.enc"), "utf8"));
    f.data = Buffer.from(Buffer.from(f.data, "base64").map((x, i) => (i === 0 ? x ^ 1 : x))).toString("base64");
    (await import("node:fs")).writeFileSync(join(dir, "secrets.enc"), JSON.stringify(f));
    await expect(new Vault(dir).get("a")).rejects.toThrow();
  });
});

describe("AppLock", () => {
  const mk = (now: { t: number }, idleMs = 1000) => {
    const vault = new Vault(dir);
    return { vault, lock: new AppLock(dir, vault, { idleMs, now: () => now.t }) };
  };

  it("with no lock set everything is allowed", () => {
    const { lock } = mk({ t: 0 });
    expect(lock.enabled).toBe(false);
    expect(lock.valid(undefined)).toBe(true);
    expect(() => lock.unlock("x")).toThrow(/No app lock/);
  });

  it("sets a passphrase (hashed on disk), seals the secrets with it, and unlock brings them back", async () => {
    const now = { t: 0 };
    const { lock, vault } = mk(now);
    await vault.set("plaid_secret", "tok-123");
    expect(() => lock.set("short")).toThrow(/at least 8/);
    const session = lock.set("correct horse battery");
    expect(lock.enabled).toBe(true);
    expect(lock.valid(session)).toBe(true);
    expect(readFileSync(join(dir, "lock.json"), "utf8")).not.toContain("correct horse");
    expect(vault.mode()).toBe("passphrase");
    expect(existsSync(join(dir, ".secret-key"))).toBe(true); // left from key-file mode, no longer used

    lock.lock();
    expect(lock.valid(session)).toBe(false);
    await expect(vault.get("plaid_secret")).rejects.toBeInstanceOf(LockedError);

    // a restarted server: sealed until the passphrase is entered
    const again = mk(now);
    expect(again.vault.sealed).toBe(true);
    expect(() => again.lock.unlock("wrong passphrase")).toThrow(/Wrong passphrase/);
    const s2 = again.lock.unlock("correct horse battery");
    expect(again.lock.valid(s2)).toBe(true);
    expect(await again.vault.get("plaid_secret")).toBe("tok-123");
  });

  it("slows down repeated wrong attempts, then recovers", () => {
    const now = { t: 0 };
    const { lock } = mk(now);
    lock.set("correct horse battery");
    lock.lock();
    for (let i = 0; i < 5; i++) expect(() => lock.unlock("nope nope nope")).toThrow(/Wrong passphrase/);
    expect(() => lock.unlock("correct horse battery")).toThrow(/Too many wrong attempts/); // even the right one is refused for a moment
    now.t += 61_000;
    expect(lock.valid(lock.unlock("correct horse battery"))).toBe(true);
  });

  it("ends a session after the idle time, and activity keeps it alive", () => {
    const now = { t: 0 };
    const { lock } = mk(now, 1000);
    const s = lock.set("correct horse battery");
    now.t = 900;
    expect(lock.valid(s)).toBe(true); // touched
    now.t = 1800;
    expect(lock.valid(s)).toBe(true);
    now.t = 3000;
    expect(lock.valid(s)).toBe(false);
    expect(lock.valid(s)).toBe(false);
  });

  it("changing or removing the lock needs the current passphrase, and removal keeps the secrets", async () => {
    const now = { t: 0 };
    const { lock, vault } = mk(now);
    await vault.set("decision_api_key", "keep-me");
    lock.set("correct horse battery");
    expect(() => lock.set("a brand new passphrase")).toThrow(/Wrong passphrase/);
    const s = lock.set("a brand new passphrase", "correct horse battery");
    expect(() => lock.clear("wrong one")).toThrow(/Wrong passphrase/);
    expect(lock.valid(s)).toBe(true);
    lock.clear("a brand new passphrase");
    expect(lock.enabled).toBe(false);
    expect(vault.mode()).toBe("key-file");
    expect(await new Vault(dir).get("decision_api_key")).toBe("keep-me");
  });
});

describe("server enforces the lock", () => {
  let db: Storage;
  let close: () => void = () => {};
  afterEach(async () => { close(); await db.close(); });

  it("RPC is refused until unlock, lock status reflects the session, and locking ends it", async () => {
    db = openNodeSqlite(":memory:");
    await migrate(db, { today: "2026-10-15" });
    const vault = new Vault(dir);
    const lock = new AppLock(dir, vault);
    const server = createApp(db, { service: createService(db, { today: () => "2026-10-15", secrets: vault }), lock }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    close = () => server.close();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown, session?: string) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(session ? { "x-session": session } : {}) }, body: JSON.stringify(body) });
    const get = (path: string, session?: string) => fetch(`${base}${path}`, { headers: session ? { "x-session": session } : {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const j = async (r: Response): Promise<any> => r.json();

    expect(await j(await get("/api/lock/status"))).toEqual({ enabled: false, locked: false });
    expect((await post("/api/rpc", { method: "meta" })).status).toBe(200); // no lock yet

    const set = await j(await post("/api/lock/set", { passphrase: "correct horse battery" }));
    expect(set.token).toMatch(/^[0-9a-f]{64}$/);
    expect(await j(await get("/api/lock/status", set.token))).toEqual({ enabled: true, locked: false });
    expect((await post("/api/rpc", { method: "meta" }, set.token)).status).toBe(200);
    expect((await post("/api/rpc", { method: "meta" })).status).toBe(401); // no session
    expect((await post("/api/rpc", { method: "meta" }, "f".repeat(64))).status).toBe(401); // made-up session
    expect(await j(await get("/api/lock/status"))).toEqual({ enabled: true, locked: true });

    // secrets travel through the service but only their names come back
    await post("/api/rpc", { method: "saveSecret", args: ["decision_api_key", "sk-live"] }, set.token);
    const status = await j(await post("/api/rpc", { method: "secretStatus" }, set.token));
    expect(status.result.set.decision_api_key).toBe(true);
    expect(JSON.stringify(status)).not.toContain("sk-live");

    await post("/api/lock/lock", {}, set.token);
    expect((await post("/api/rpc", { method: "meta" }, set.token)).status).toBe(401);
    expect((await post("/api/lock/unlock", { passphrase: "wrong wrong wrong" })).status).toBe(400);
    const un = await j(await post("/api/lock/unlock", { passphrase: "correct horse battery" }));
    expect((await post("/api/rpc", { method: "meta" }, un.token)).status).toBe(200);

    // changing the lock needs the session
    expect((await post("/api/lock/clear", { current: "correct horse battery" })).status).toBe(401);
    expect((await post("/api/lock/clear", { current: "correct horse battery" }, un.token)).status).toBe(200);
    expect(await j(await get("/api/lock/status"))).toEqual({ enabled: false, locked: false });
    expect((await post("/api/rpc", { method: "meta" })).status).toBe(200);
  }, 30000);
});
