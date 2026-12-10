/**
 * Encrypted secrets file for the local server (AES-256-GCM). Two modes:
 *  - "key-file": the key is a random file next to the database (mode 0600). This keeps secrets out of app.db, logs and
 *    backups of the database, but anyone who can read the whole data folder can read them.
 *  - "passphrase": the key is derived from the app-lock passphrase (scrypt) and exists only in memory after unlock, so
 *    the secrets are unreadable at rest until you unlock the app.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretStore } from "@ft/core";

interface FileShape {
  v: 1;
  mode: "key-file" | "passphrase";
  salt?: string;
  iv: string;
  tag: string;
  data: string;
}

export class LockedError extends Error {
  constructor(message = "The app is locked.") {
    super(message);
    this.name = "LockedError";
  }
}

export const deriveKey = (passphrase: string, salt: Buffer): Buffer => scryptSync(passphrase.normalize("NFKC"), salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });

export class Vault implements SecretStore {
  private file: string;
  private keyFile: string;
  private key: Buffer | null = null;

  constructor(dir: string) {
    this.file = join(dir, "secrets.enc");
    this.keyFile = join(dir, ".secret-key");
    if (this.mode() === "key-file") this.key = this.fileKey();
  }

  private read(): FileShape | null {
    return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as FileShape) : null;
  }

  mode(): "key-file" | "passphrase" {
    return this.read()?.mode ?? "key-file";
  }

  private fileKey(): Buffer {
    if (!existsSync(this.keyFile)) {
      writeFileSync(this.keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
      chmodSync(this.keyFile, 0o600);
    }
    return Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "base64");
  }

  get sealed(): boolean {
    return this.key === null;
  }

  private decrypt(f: FileShape, key: Buffer): Record<string, string> {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(f.iv, "base64"));
    d.setAuthTag(Buffer.from(f.tag, "base64"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(f.data, "base64")), d.final()]).toString("utf8"));
  }

  private write(values: Record<string, string>, key: Buffer, mode: FileShape["mode"], salt?: Buffer): void {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([c.update(JSON.stringify(values), "utf8"), c.final()]);
    const out: FileShape = { v: 1, mode, ...(salt ? { salt: salt.toString("base64") } : {}), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private values(): Record<string, string> {
    if (!this.key) throw new LockedError();
    const f = this.read();
    return f ? this.decrypt(f, this.key) : {};
  }

  async get(name: string) { return this.values()[name] ?? null; }
  async names() { return Object.keys(this.values()).sort(); }

  async set(name: string, value: string) {
    const v = this.values();
    v[name] = value;
    this.persist(v);
  }

  async delete(name: string) {
    const v = this.values();
    delete v[name];
    this.persist(v);
  }

  private persist(v: Record<string, string>) {
    const f = this.read();
    this.write(v, this.key!, f?.mode ?? "key-file", f?.salt ? Buffer.from(f.salt, "base64") : undefined);
  }

  /** Passphrase mode: derive the key and check it against the file. Throws if the passphrase is wrong. */
  unlockWith(passphrase: string): void {
    const f = this.read();
    if (!f) return void (this.key = deriveKey(passphrase, randomBytes(16)));
    if (f.mode !== "passphrase") return;
    const key = deriveKey(passphrase, Buffer.from(f.salt!, "base64"));
    this.decrypt(f, key); // authenticates: throws on a wrong key
    this.key = key;
  }

  /** Forget the key from memory (passphrase mode only). */
  seal(): void {
    if (this.mode() === "passphrase") this.key = null;
  }

  /** Re-encrypt under a key derived from `passphrase`. The vault must be unlocked. */
  useKeyFromPassphrase(passphrase: string): void {
    const values = this.values();
    const salt = randomBytes(16);
    const key = deriveKey(passphrase, salt);
    this.write(values, key, "passphrase", salt);
    this.key = key;
  }

  /** Re-encrypt under the key file again (when the app lock is removed). The vault must be unlocked. */
  useKeyFile(): void {
    const values = this.values();
    const key = this.fileKey();
    this.write(values, key, "key-file");
    this.key = key;
  }
}
