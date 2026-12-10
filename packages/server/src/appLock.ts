/**
 * App lock for the local server. While a passphrase is set, every RPC call needs a session token from `unlock`, and
 * sessions end after being idle, or on `lock`. Wrong attempts are slowed down. The passphrase is stored only as a scrypt
 * hash, and also derives the key that encrypts the secret vault, so locking really seals the secrets.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Vault, deriveKey } from "./vault";

interface LockFile {
  v: 1;
  salt: string;
  hash: string;
}

export const MIN_PASSPHRASE = 8;

export class AppLock {
  private file: string;
  private sessions = new Map<string, number>();
  private failures = 0;
  private blockedUntil = 0;

  constructor(dir: string, private vault: Vault, private opts: { idleMs?: number; now?: () => number } = {}) {
    this.file = join(dir, "lock.json");
  }

  private now = () => (this.opts.now ?? Date.now)();
  private get idleMs() { return this.opts.idleMs ?? 15 * 60_000; }
  private read(): LockFile | null { return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as LockFile) : null; }
  get enabled(): boolean { return this.read() !== null; }

  /** True when the request may use the app: no lock, or a live session (which this touches). */
  valid(token: string | undefined): boolean {
    if (!this.enabled) return true;
    const seen = token ? this.sessions.get(token) : undefined;
    if (seen === undefined) return false;
    if (this.now() - seen > this.idleMs) {
      this.lock();
      return false;
    }
    this.sessions.set(token!, this.now());
    return true;
  }

  private matches(passphrase: string, f: LockFile): boolean {
    const a = deriveKey(passphrase, Buffer.from(f.salt, "base64"));
    const b = Buffer.from(f.hash, "base64");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private guard(): void {
    const wait = this.blockedUntil - this.now();
    if (wait > 0) throw new Error(`Too many wrong attempts. Try again in ${Math.ceil(wait / 1000)} seconds.`);
  }

  private fail(): never {
    this.failures++;
    if (this.failures >= 5) this.blockedUntil = this.now() + Math.min(60_000, 1000 * 2 ** (this.failures - 5));
    throw new Error("Wrong passphrase.");
  }

  /** Returns a session token. */
  unlock(passphrase: string): string {
    const f = this.read();
    if (!f) throw new Error("No app lock is set.");
    this.guard();
    if (!this.matches(passphrase, f)) this.fail();
    this.failures = 0;
    this.vault.unlockWith(passphrase);
    const token = randomBytes(32).toString("hex");
    this.sessions.set(token, this.now());
    return token;
  }

  /** End every session and seal the secrets. */
  lock(): void {
    this.sessions.clear();
    this.vault.seal();
  }

  /** Turn the lock on, or change the passphrase (then `current` is required). Returns a fresh session. */
  set(passphrase: string, current?: string): string {
    if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use at least ${MIN_PASSPHRASE} characters.`);
    const f = this.read();
    if (f) {
      this.guard();
      if (!current || !this.matches(current, f)) this.fail();
      this.failures = 0;
    }
    const salt = randomBytes(16);
    const hash = deriveKey(passphrase, salt);
    this.vault.useKeyFromPassphrase(passphrase); // re-encrypt first: if it fails, the old lock stays in place
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 1, salt: salt.toString("base64"), hash: hash.toString("base64") } satisfies LockFile), { mode: 0o600 });
    renameSync(tmp, this.file);
    this.sessions.clear();
    const token = randomBytes(32).toString("hex");
    this.sessions.set(token, this.now());
    return token;
  }

  /** Turn the lock off. Needs the current passphrase. */
  clear(current: string): void {
    const f = this.read();
    if (!f) return;
    this.guard();
    if (!this.matches(current, f)) this.fail();
    this.failures = 0;
    this.vault.useKeyFile();
    unlinkSync(this.file);
    this.sessions.clear();
  }
}
