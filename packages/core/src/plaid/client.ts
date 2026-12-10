/**
 * Minimal client for Plaid's REST API (https://plaid.com/docs/api/). Only what transaction syncing needs. Written against
 * the documented endpoints; it has been exercised only with a scripted fake in tests, never with a real Plaid account.
 * The secret is sent in the request body as Plaid requires and is never put in an error message or a log.
 */
import type { FetchLike } from "../llm/client";

export type PlaidEnv = "sandbox" | "production";
export const PLAID_HOSTS: Record<PlaidEnv, string> = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" };

export class PlaidError extends Error {
  constructor(public code: string, public type: string, message: string, public status: number) {
    super(message);
    this.name = "PlaidError";
  }
}

export interface PlaidTransaction {
  transaction_id: string;
  account_id: string;
  /** Plaid reports money leaving the account as positive, the same convention as this app. */
  amount: number;
  iso_currency_code: string | null;
  date: string;
  name: string;
  original_description?: string | null;
  merchant_name?: string | null;
  pending: boolean;
}
export interface PlaidAccount {
  account_id: string;
  name: string;
  official_name?: string | null;
  mask?: string | null;
}
export interface SyncPage {
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  removed: Array<{ transaction_id: string }>;
  accounts?: PlaidAccount[];
  next_cursor: string;
  has_more: boolean;
}

export class PlaidClient {
  constructor(private o: { clientId: string; secret: string; env: PlaidEnv; fetchFn?: FetchLike; timeoutMs?: number }) {}

  private async call<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const f = this.o.fetchFn ?? ((url, init) => fetch(url, init) as ReturnType<FetchLike>);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.o.timeoutMs ?? 30_000);
    try {
      const res = await f(`${PLAID_HOSTS[this.o.env]}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: this.o.clientId, secret: this.o.secret, ...body }), signal: ctl.signal });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw new PlaidError(String(json.error_code ?? "UNKNOWN"), String(json.error_type ?? "UNKNOWN"), String(json.error_message ?? `Plaid answered ${res.status}`), res.status);
      return json as T;
    } catch (e) {
      if (e instanceof PlaidError) throw e;
      throw new PlaidError("NETWORK", "NETWORK", "Couldn't reach Plaid.", 0);
    } finally {
      clearTimeout(timer);
    }
  }

  async linkTokenCreate(clientUserId: string): Promise<string> {
    const r = await this.call<{ link_token: string }>("/link/token/create", { client_name: "Finance Tracker", language: "en", country_codes: ["US"], products: ["transactions"], user: { client_user_id: clientUserId } });
    return r.link_token;
  }
  exchangePublicToken(publicToken: string) {
    return this.call<{ access_token: string; item_id: string }>("/item/public_token/exchange", { public_token: publicToken });
  }
  async accountsGet(accessToken: string): Promise<PlaidAccount[]> {
    return (await this.call<{ accounts: PlaidAccount[] }>("/accounts/get", { access_token: accessToken })).accounts;
  }
  transactionsSync(accessToken: string, cursor: string | null): Promise<SyncPage> {
    return this.call<SyncPage>("/transactions/sync", { access_token: accessToken, ...(cursor ? { cursor } : {}), count: 500, options: { include_original_description: true } });
  }
  async itemRemove(accessToken: string): Promise<void> {
    await this.call("/item/remove", { access_token: accessToken });
  }
}
