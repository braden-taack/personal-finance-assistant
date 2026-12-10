import { beforeEach, describe, expect, it } from "vitest";
import { MemorySecretStore, createService, fetchTransactions, insertTransactions, migrate, plaid, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const TODAY = "2026-10-15";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
let s: Storage;
let secrets: MemorySecretStore;
let calls: Array<{ url: string; body: R }>;
type Handler = (body: R) => { status?: number; json: R } | Promise<{ status?: number; json: R }>;
let routes: Record<string, Handler[]>;

const fakePlaid = async (url: string, init?: { body?: string }) => {
  const path = url.replace(/^https:\/\/[^/]+/, "");
  const body = JSON.parse(init!.body!) as R;
  calls.push({ url, body });
  const h = routes[path]?.shift();
  if (!h) return { ok: false, status: 500, json: async () => ({ error_code: "UNSCRIPTED", error_type: "TEST", error_message: `no script for ${path}` }), text: async () => "" };
  const r = await h(body);
  return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json, text: async () => JSON.stringify(r.json) };
};
const on = (path: string, ...hs: Handler[]) => void (routes[path] = [...(routes[path] ?? []), ...hs]);
const tx = (id: string, o: R = {}) => ({ transaction_id: id, account_id: "acc1", amount: 12.34, iso_currency_code: "USD", date: "2026-10-10", name: `MERCHANT ${id}`, original_description: `MERCHANT ${id} 4411`, pending: false, ...o });
const page = (o: R = {}) => ({ added: [], modified: [], removed: [], next_cursor: "c1", has_more: false, ...o });
const service = (plaidOk = true) => createService(s, { today: () => TODAY, secrets, fetchFn: fakePlaid, plaid: plaidOk });

async function connected() {
  const svc = service();
  await svc.saveSecret("plaid_client_id", "client-abc");
  await svc.saveSecret("plaid_secret", "SUPER-SECRET-VALUE");
  await svc.plaidConfigure({ enabled: true });
  on("/item/public_token/exchange", () => ({ json: { access_token: "access-sandbox-TOKEN", item_id: "item1" } }));
  on("/accounts/get", () => ({ json: { accounts: [{ account_id: "acc1", name: "Quicksilver", mask: "1234" }, { account_id: "acc2", name: "Savings", mask: "9" }] } }));
  await svc.plaidConnect({ publicToken: "public-sandbox-1", institution: "Capital One" });
  return svc;
}

beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: TODAY });
  secrets = new MemorySecretStore();
  calls = [];
  routes = {};
});

describe("off by default", () => {
  it("does nothing and touches no network until it is turned on and configured", async () => {
    const svc = service();
    expect(await svc.plaidStatus()).toMatchObject({ available: true, enabled: false, env: "sandbox", keysSet: { clientId: false, secret: false }, items: [] });
    for (const call of [() => svc.plaidLinkToken(), () => svc.plaidSync(), () => svc.plaidConnect({ publicToken: "x", institution: "y" }), () => svc.plaidDisconnect("i"), () => svc.plaidSetAccountBank("i", "a", null)]) {
      await expect(call()).rejects.toThrow(/turned off/);
    }
    expect(calls).toHaveLength(0);
    await svc.plaidConfigure({ enabled: true });
    await expect(svc.plaidLinkToken()).rejects.toThrow(/Save your Plaid client id and secret/);
    expect(calls).toHaveLength(0);
  });

  it("is unavailable on a service that must not hold the secret (the phone)", async () => {
    const svc = service(false);
    expect((await svc.plaidStatus()).available).toBe(false);
    await expect(svc.plaidConfigure({ enabled: true })).rejects.toThrow(/only available through the local server/);
    await expect(svc.plaidSync()).rejects.toThrow(/only available through the local server/);
  });

  it("validates the environment", async () => {
    await expect(service().plaidConfigure({ env: "development" as never })).rejects.toThrow(/sandbox or production/);
  });
});

describe("Link and connect", () => {
  it("creates a link token with the documented request, and keeps keys and tokens out of the database", async () => {
    const svc = service();
    await svc.saveSecret("plaid_client_id", "client-abc");
    await svc.saveSecret("plaid_secret", "SUPER-SECRET-VALUE");
    await svc.plaidConfigure({ enabled: true });
    on("/link/token/create", () => ({ json: { link_token: "link-sandbox-123" } }));
    expect(await svc.plaidLinkToken()).toEqual({ linkToken: "link-sandbox-123" });
    expect(calls[0]!.url).toBe("https://sandbox.plaid.com/link/token/create");
    expect(calls[0]!.body).toMatchObject({ client_id: "client-abc", secret: "SUPER-SECRET-VALUE", products: ["transactions"], country_codes: ["US"], client_name: "Finance Tracker" });
    expect(calls[0]!.body.user.client_user_id).toMatch(/^[0-9a-f]{16}$/);
    await svc.plaidConfigure({ env: "production" });
    on("/link/token/create", () => ({ json: { link_token: "l2" } }));
    await svc.plaidLinkToken();
    expect(calls[1]!.url.startsWith("https://production.plaid.com/")).toBe(true);
    expect(calls[1]!.body.user.client_user_id).toBe(calls[0]!.body.user.client_user_id); // stable per install
  });

  it("stores the access token only in the secret store; status shows institutions and accounts but never a secret", async () => {
    const svc = await connected();
    expect(await secrets.get("plaid_token_item1")).toBe("access-sandbox-TOKEN");
    const everythingInDb = JSON.stringify([...(await s.all("SELECT * FROM settings")), ...(await s.all("SELECT * FROM transactions"))]);
    for (const secret of ["access-sandbox-TOKEN", "SUPER-SECRET-VALUE", "client-abc"]) expect(everythingInDb).not.toContain(secret);
    const st = await svc.plaidStatus();
    expect(JSON.stringify(st)).not.toMatch(/access-sandbox|SUPER-SECRET|cursor/);
    expect(st.items).toHaveLength(1);
    expect(st.items[0]).toMatchObject({ itemId: "item1", institution: "Capital One", lastSync: null });
    expect(st.items[0]!.accounts).toEqual([{ id: "acc1", name: "Quicksilver", mask: "1234", bank: "C1" }, { id: "acc2", name: "Savings", mask: "9", bank: "C1" }]); // bank guessed from the institution
    expect((await svc.secretStatus()).set).toMatchObject({ plaid_client_id: true, plaid_secret: true });
    await svc.plaidSetAccountBank("item1", "acc2", "FIDELITY");
    expect((await svc.plaidStatus()).items[0]!.accounts[1]!.bank).toBe("FIDELITY");
    await expect(svc.plaidSetAccountBank("item1", "acc2", "NOPE")).rejects.toThrow(/Choose one of your banks/);
    await expect(svc.plaidSetAccountBank("item1", "zzz", null)).rejects.toThrow(/isn't connected/);
  });
});

describe("syncing", () => {
  it("pulls every page, skips pending and foreign rows, stores external ids, and queues unfamiliar rows for review", async () => {
    const svc = await connected();
    on("/transactions/sync",
      (b) => (expect(b.cursor).toBeUndefined(), { json: page({ added: [tx("t1"), tx("t2", { pending: true }), tx("t3", { iso_currency_code: "EUR" })], next_cursor: "c1", has_more: true }) }),
      (b) => (expect(b.cursor).toBe("c1"), { json: page({ added: [tx("t4", { amount: -5, date: "2026-10-11" })], next_cursor: "c2", has_more: false, accounts: [{ account_id: "acc1", name: "Quicksilver", mask: "1234" }] }) }));
    const [r] = await svc.plaidSync();
    expect(r).toMatchObject({ institution: "Capital One", added: 2, modified: 0, removed: 0, skippedDuplicates: 0, skippedPendingOrForeign: 2, needsReview: 2 });
    const rows = (await fetchTransactions(s)).sort((a, b) => (a.external_id! < b.external_id! ? -1 : 1));
    expect(rows.map((x) => [x.external_id, x.bank, x.amount, x.import_batch, x.needs_review])).toEqual([["t1", "C1", 12.34, "plaid-2026-10-15", 1], ["t4", "C1", -5, "plaid-2026-10-15", 1]]);
    expect(rows[0]!.description).toBe("MERCHANT t1 4411"); // the bank's original description, like a CSV export
    expect(calls.filter((c) => c.url.endsWith("/transactions/sync"))[0]!.body).toMatchObject({ access_token: "access-sandbox-TOKEN", count: 500, options: { include_original_description: true } });
    expect((await svc.plaidStatus()).items[0]!.lastSync).toBe(TODAY);
    // the next sync starts from the saved cursor
    on("/transactions/sync", (b) => (expect(b.cursor).toBe("c2"), { json: page({ next_cursor: "c3" }) }));
    expect((await svc.plaidSync())[0]).toMatchObject({ added: 0 });
  });

  it("a repeated delivery never creates duplicates (external id), and an exact copy of a CSV row is skipped", async () => {
    const svc = await connected();
    await insertTransactions(s, [{ date: "2026-10-10", bank: "C1", description: "MERCHANT csv1 4411", amount: 12.34, category: "Groceries", cat_source: "manual" }], "csv");
    on("/transactions/sync", () => ({ json: page({ added: [tx("t1"), tx("csv1", { name: "MERCHANT csv1 4411", original_description: "MERCHANT csv1 4411" })], next_cursor: "c1" }) }));
    expect((await svc.plaidSync())[0]).toMatchObject({ added: 1, skippedDuplicates: 1 }); // csv1 matched the CSV row exactly
    // Plaid sends the same rows again after a cursor reset
    on("/transactions/sync", () => ({ json: page({ added: [tx("t1")], next_cursor: "c1" }) }));
    expect((await svc.plaidSync())[0]).toMatchObject({ added: 0, skippedDuplicates: 1 });
    expect(await fetchTransactions(s)).toHaveLength(2);
  });

  it("a similar but not identical CSV row is imported and flagged for review instead of dropped", async () => {
    const svc = await connected();
    await insertTransactions(s, [{ date: "2026-10-08", bank: "C1", description: "Whole Foods Market NYC", amount: 12.34, category: "Groceries", cat_source: "manual" }], "csv");
    on("/transactions/sync", () => ({ json: page({ added: [tx("w1", { name: "WHOLE FOODS #999", original_description: "WHOLE FOODS #999", date: "2026-10-10" })] }) }));
    expect((await svc.plaidSync())[0]).toMatchObject({ added: 1, skippedDuplicates: 0, needsReview: 1 });
  });

  it("applies modified and removed rows without touching the user's category", async () => {
    const svc = await connected();
    on("/transactions/sync", () => ({ json: page({ added: [tx("m1"), tx("r1")] }) }));
    await svc.plaidSync();
    const m1 = (await fetchTransactions(s)).find((t) => t.external_id === "m1")!;
    await svc.updateTransactions([m1.id], { category: "Groceries" });
    on("/transactions/sync", () => ({ json: page({ modified: [tx("m1", { amount: 20, date: "2026-10-12", original_description: "MERCHANT m1 CORRECTED" })], removed: [{ transaction_id: "r1" }, { transaction_id: "never-seen" }], next_cursor: "c2" }) }));
    expect((await svc.plaidSync())[0]).toMatchObject({ added: 0, modified: 1, removed: 1 });
    const rows = await fetchTransactions(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ external_id: "m1", amount: 20, date: "2026-10-12", description: "MERCHANT m1 CORRECTED", category: "Groceries", cat_source: "manual" });
  });

  it("restarts when Plaid says the data changed during pagination, and then succeeds", async () => {
    const svc = await connected();
    on("/transactions/sync",
      () => ({ json: page({ added: [tx("x1")], next_cursor: "p1", has_more: true }) }),
      () => ({ status: 400, json: { error_code: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION", error_type: "TRANSACTION_ERROR", error_message: "mutated" } }),
      (b) => (expect(b.cursor).toBeUndefined(), { json: page({ added: [tx("x1"), tx("x2")], next_cursor: "p9" }) }));
    expect((await svc.plaidSync())[0]).toMatchObject({ added: 2 });
    expect(await fetchTransactions(s)).toHaveLength(2);
  });

  it("explains Plaid and network errors without leaking the secret, and leaves the cursor alone", async () => {
    const svc = await connected();
    on("/transactions/sync", () => ({ status: 400, json: { error_code: "ITEM_LOGIN_REQUIRED", error_type: "ITEM_ERROR", error_message: "the login details of this item have changed" } }));
    await expect(svc.plaidSync()).rejects.toThrow(/ITEM_LOGIN_REQUIRED/);
    const offline = createService(s, { today: () => TODAY, secrets, plaid: true, fetchFn: async () => { throw new Error("ECONNRESET with SUPER-SECRET-VALUE in it"); } });
    const err = await offline.plaidSync().catch((e: Error) => e);
    expect((err as Error).message).toBe("Couldn't reach Plaid.");
    expect(JSON.stringify(err)).not.toContain("SUPER-SECRET");
    on("/transactions/sync", (b) => (expect(b.cursor).toBeUndefined(), { json: page({ added: [tx("ok1")] }) })); // nothing was saved by the failures
    expect((await svc.plaidSync())[0]).toMatchObject({ added: 1 });
  });
});

describe("disconnect", () => {
  it("removes the item at Plaid, deletes its token, forgets it, and keeps the imported transactions", async () => {
    const svc = await connected();
    on("/transactions/sync", () => ({ json: page({ added: [tx("keep1")] }) }));
    await svc.plaidSync();
    on("/item/remove", (b) => (expect(b.access_token).toBe("access-sandbox-TOKEN"), { json: { request_id: "r" } }));
    await svc.plaidDisconnect("item1");
    expect(calls.at(-1)!.url).toMatch(/\/item\/remove$/);
    expect(await secrets.get("plaid_token_item1")).toBeNull();
    expect((await svc.plaidStatus()).items).toEqual([]);
    expect(await fetchTransactions(s)).toHaveLength(1);
    // an item Plaid no longer knows is still forgotten locally
    const again = await connected();
    on("/item/remove", () => ({ status: 400, json: { error_code: "ITEM_NOT_FOUND", error_type: "ITEM_ERROR", error_message: "gone" } }));
    await again.plaidDisconnect("item1");
    expect((await again.plaidStatus()).items).toEqual([]);
  });

  it("a Plaid failure on disconnect is reported and the token is kept so it can be retried", async () => {
    const svc = await connected();
    on("/item/remove", () => ({ status: 500, json: { error_code: "INTERNAL_SERVER_ERROR", error_type: "API_ERROR", error_message: "try later" } }));
    await expect(svc.plaidDisconnect("item1")).rejects.toThrow(/INTERNAL_SERVER_ERROR/);
    expect(await secrets.get("plaid_token_item1")).toBe("access-sandbox-TOKEN");
    expect((await svc.plaidStatus()).items).toHaveLength(1);
  });
});
