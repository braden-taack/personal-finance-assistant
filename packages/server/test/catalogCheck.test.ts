import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const script = join(__dirname, "../src/cli/catalogCheck.ts");
const run = (today: string, ...args: string[]) =>
  spawnSync("npx", ["tsx", script, ...args], { env: { ...process.env, FT_TODAY: today, NODE_NO_WARNINGS: "1" }, encoding: "utf8", cwd: join(__dirname, "..") });

describe("catalog:check", () => {
  it("passes when the catalog is valid and fresh, and ignores age without --fresh", () => {
    const fresh = run("2026-12-10", "--fresh");
    expect(fresh.status).toBe(0);
    expect(fresh.stdout).toMatch(/6 entries/);
    const old = run("2027-03-01");
    expect(old.status).toBe(0); // old data alone isn't an error unless asked
    expect(old.stdout).toMatch(/STALE \(6\)/);
  }, 60000);

  it("fails with --fresh when entries are older than the limit, naming each one with its source", () => {
    const r = run("2027-03-01", "--fresh");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/card-wells-fargo-active-cash: as of 2026-11-25 \(96 days\) https:\/\//);
  }, 60000);
});
