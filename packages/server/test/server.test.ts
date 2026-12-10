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
    } finally {
      server.close();
    }
  });
});
