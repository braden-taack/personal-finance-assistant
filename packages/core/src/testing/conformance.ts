/** Behavior every Storage adapter must share. Call from each adapter's test file. */
import { describe, expect, it } from "vitest";
import type { Storage } from "../storage/types";

export function storageConformance(name: string, open: () => Promise<Storage>): void {
  describe(`Storage conformance: ${name}`, () => {
    const withDb = async (fn: (s: Storage) => Promise<void>) => {
      const s = await open();
      try {
        await fn(s);
      } finally {
        await s.close();
      }
    };

    it("runs DDL, inserts and reads rows back", () =>
      withDb(async (s) => {
        await s.exec("CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT, b REAL, c INTEGER)");
        const r = await s.run("INSERT INTO t(a,b,c) VALUES(?,?,?)", ["x", 1.5, null]);
        expect(r).toEqual({ changes: 1, lastInsertId: 1 });
        await s.run("INSERT INTO t(a,b,c) VALUES(?,?,?)", ["y", 2, 7]);
        expect(await s.all("SELECT a,b,c FROM t ORDER BY id")).toEqual([
          { a: "x", b: 1.5, c: null },
          { a: "y", b: 2, c: 7 },
        ]);
        expect(await s.get("SELECT a FROM t WHERE id=?", [2])).toEqual({ a: "y" });
        expect(await s.get("SELECT a FROM t WHERE id=?", [99])).toBeUndefined();
      }));

    it("reports changes for updates and deletes", () =>
      withDb(async (s) => {
        await s.exec("CREATE TABLE t(a INTEGER); INSERT INTO t VALUES (1),(2),(3)");
        expect((await s.run("UPDATE t SET a=a+10 WHERE a>1")).changes).toBe(2);
        expect((await s.run("DELETE FROM t")).changes).toBe(3);
      }));

    it("commits a transaction that resolves", () =>
      withDb(async (s) => {
        await s.exec("CREATE TABLE t(a INTEGER)");
        await s.transaction(async (tx) => {
          await tx.run("INSERT INTO t VALUES (1)");
          await tx.run("INSERT INTO t VALUES (2)");
        });
        expect(await s.all("SELECT a FROM t")).toHaveLength(2);
      }));

    it("rolls back a transaction that throws, and rethrows", () =>
      withDb(async (s) => {
        await s.exec("CREATE TABLE t(a INTEGER)");
        await expect(
          s.transaction(async (tx) => {
            await tx.run("INSERT INTO t VALUES (1)");
            throw new Error("boom");
          }),
        ).rejects.toThrow("boom");
        expect(await s.all("SELECT a FROM t")).toHaveLength(0);
        // the connection is still usable afterwards
        await s.run("INSERT INTO t VALUES (3)");
        expect(await s.all("SELECT a FROM t")).toHaveLength(1);
      }));

    it("rejects nested transactions", () =>
      withDb(async (s) => {
        await expect(s.transaction((tx) => tx.transaction(async () => undefined))).rejects.toThrow(/nested/i);
      }));

    it("supports PRAGMA user_version inside a transaction", () =>
      withDb(async (s) => {
        await s.transaction(async (tx) => {
          await tx.exec("PRAGMA user_version = 5");
        });
        expect(await s.get("PRAGMA user_version")).toEqual({ user_version: 5 });
      }));

    it("enforces CHECK constraints with an error", () =>
      withDb(async (s) => {
        await s.exec("CREATE TABLE t(k TEXT CHECK (k IN ('a','b')))");
        await expect(s.run("INSERT INTO t VALUES ('z')")).rejects.toThrow();
      }));
  });
}
