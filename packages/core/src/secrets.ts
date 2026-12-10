/**
 * Where secrets live (API keys, bank tokens). Never in the SQLite database or in logs: the database holds budgets and
 * transactions, secrets sit behind this interface. Adapters: Android Keystore (expo-secure-store), an encrypted file on
 * the local server, and an in-memory one for tests.
 */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  /** Names that currently have a value (never the values). */
  names(): Promise<string[]>;
}

/** The secrets the app knows about. The UI can set or clear only these. */
export const SECRET_NAMES = ["decision_api_key", "plaid_client_id", "plaid_secret"] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

export const isSecretName = (n: string): n is SecretName => (SECRET_NAMES as readonly string[]).includes(n);

export class MemorySecretStore implements SecretStore {
  private m = new Map<string, string>();
  async get(n: string) { return this.m.get(n) ?? null; }
  async set(n: string, v: string) { this.m.set(n, v); }
  async delete(n: string) { this.m.delete(n); }
  async names() { return [...this.m.keys()].sort(); }
}
