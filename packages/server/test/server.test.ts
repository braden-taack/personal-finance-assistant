import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Storage } from "@ft/core";
import { migrate } from "@ft/core";
import { openNodeSqlite } from "../src/nodeSqliteStorage";
import { createApp } from "../src/server";

let db: Storage | undefined;
afterEach(async () => void (await db?.close()));

describe("server", () => {
  it("answers /api/health with the schema version and 404s elsewhere", async () => {
    db = openNodeSqlite(":memory:");
    await migrate(db);
    const server = createApp(db).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ ok: true, schemaVersion: 7 });
      expect((await fetch(`${base}/nope`)).status).toBe(404);
      // CORS: local web origin allowed, foreign origin gets no allow header
      const ok = await fetch(`${base}/api/health`, { headers: { origin: "http://localhost:8081" } });
      expect(ok.headers.get("access-control-allow-origin")).toBe("http://localhost:8081");
      const bad = await fetch(`${base}/api/health`, { headers: { origin: "https://evil.example" } });
      expect(bad.headers.get("access-control-allow-origin")).toBeNull();
      const pre = await fetch(`${base}/api/health`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
      expect(pre.status).toBe(403);
    } finally {
      server.close();
    }
  });
});
