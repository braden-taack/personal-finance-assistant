import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createService, migrate, type Storage } from "@ft/core";
import { openNodeSqlite } from "../src/nodeSqliteStorage";
import { backupBeforeImport, createApp } from "../src/server";

let db: Storage;
let dir: string;
let close: () => void = () => {};
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ft-srv-"));
  db = openNodeSqlite(join(dir, "app.db"));
  await migrate(db, { today: "2026-10-15" });
});
afterEach(async () => {
  close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function start(opts: Parameters<typeof createApp>[1] = {}) {
  const server = createApp(db, opts).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  close = () => server.close();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response): Promise<any> => r.json();
const rpc = (base: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
  fetch(`${base}/api/rpc`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("health and CORS", () => {
  it("answers /api/health, 404s elsewhere, and only allows local web origins", async () => {
    const base = await start();
    expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ ok: true, schemaVersion: 7 });
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    const ok = await fetch(`${base}/api/health`, { headers: { origin: "http://localhost:8081" } });
    expect(ok.headers.get("access-control-allow-origin")).toBe("http://localhost:8081");
    const bad = await fetch(`${base}/api/health`, { headers: { origin: "https://evil.example" } });
    expect(bad.status).toBe(403);
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    expect((await fetch(`${base}/api/health`, { method: "OPTIONS", headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(`${base}/api/health`, { method: "OPTIONS", headers: { origin: "http://localhost:8081" } })).status).toBe(204);
  });
});

describe("RPC", () => {
  it("calls service methods and returns JSON results; unknown methods and bad input fail cleanly", async () => {
    const base = await start({ service: createService(db, { today: () => "2026-10-15" }) });
    const meta = await json(await rpc(base, { method: "meta", args: [] }));
    expect(meta.result).toMatchObject({ thisMonth: "2026-10", schemaVersion: 7 });
    const add = await rpc(base, { method: "addTransaction", args: [{ date: "2026-10-02", description: "Coffee", amount: 4.5 }] });
    expect((await json(add)).result).toBe(1);
    const tx = await json(await rpc(base, { method: "transactions", args: [{ text: "coffee" }] }));
    expect(tx.result.rows[0]).toMatchObject({ description: "Coffee", amount: 4.5 });

    const err = await rpc(base, { method: "addTransaction", args: [{ date: "bad", description: "x", amount: 1 }] });
    expect(err.status).toBe(400);
    expect((await json(err)).error).toMatch(/date/);
    expect((await rpc(base, { method: "nope", args: [] })).status).toBe(404);
    expect((await rpc(base, { method: "constructor", args: [] })).status).toBe(404); // not an own service method
    expect((await rpc(base, "not json")).status).toBe(400);
    expect((await rpc(base, { method: "meta" })).status).toBe(200); // args default to []
  });

  it("requires application/json, a loopback Host, and an allowed Origin", async () => {
    const base = await start({ service: createService(db, { today: () => "2026-10-15" }) });
    expect((await rpc(base, { method: "meta" }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await rpc(base, { method: "meta" }, { "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
    expect((await rpc(base, { method: "meta" }, { "content-type": "application/json", origin: "http://localhost:8081" })).status).toBe(200);
    // DNS rebinding: a hostile name pointing at 127.0.0.1 sends its own Host header
    const port = new URL(base).port;
    const rebinding = await new Promise<number>((resolve) => {
      import("node:http").then(({ request }) => {
        const r = request({ host: "127.0.0.1", port, path: "/api/health", headers: { host: "evil.example" } }, (res) => resolve(res.statusCode ?? 0));
        r.end();
      });
    });
    expect(rebinding).toBe(403);
  });

  it("accepts same-origin requests on any port (the server's own pages) but still rejects other sites", async () => {
    const base = await start({ service: createService(db, { today: () => "2026-10-15" }), origins: [] });
    const same = { "content-type": "application/json", origin: base };
    expect((await rpc(base, { method: "meta" }, same)).status).toBe(200);
    expect((await rpc(base, { method: "meta" }, { ...same, origin: "http://localhost:8081" })).status).toBe(403);
  });

  it("has no RPC without a service", async () => {
    const base = await start();
    expect((await rpc(base, { method: "meta" })).status).toBe(404);
  });
});

describe("static web app", () => {
  it("serves files and falls back to index.html, but never escapes the directory", async () => {
    const web = join(dir, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<html>app</html>");
    writeFileSync(join(web, "a.js"), "console.log(1)");
    writeFileSync(join(dir, "secret.txt"), "secret");
    const base = await start({ webDir: web });
    const index = await fetch(`${base}/`);
    expect(await index.text()).toBe("<html>app</html>");
    expect((await fetch(`${base}/a.js`)).headers.get("content-type")).toBe("text/javascript");
    expect(await (await fetch(`${base}/some/route`)).text()).toBe("<html>app</html>");
    const traversal = await fetch(`${base}/..%2Fsecret.txt`);
    expect(await traversal.text()).not.toContain("secret");
    expect((await fetch(`${base}/api/unknown`)).status).toBe(404);
  });
});

describe("backupBeforeImport", () => {
  it("writes a dated copy once and keeps only the newest five", async () => {
    const dbPath = join(dir, "app.db");
    for (let i = 0; i < 7; i++) await backupBeforeImport(db, dbPath, new Date(Date.UTC(2026, 9, 10 + i, 12, 0, 0)));
    const backups = readdirSync(dir).filter((f) => f.includes(".pre-import-"));
    expect(backups).toHaveLength(5);
    expect(backups[0]).toBe("app.pre-import-20261012120000.db");
  });
});
