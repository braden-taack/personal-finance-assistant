/**
 * Small local API server. Binds to localhost only.
 *
 *  GET  /api/health   schema version
 *  POST /api/rpc      { method, args } -> the FinanceService method's result (JSON)
 *  GET  /*            the built web app, when a web directory is configured
 *
 * Protection against other web pages and DNS rebinding (the server holds financial data, so a page you visit must not
 * be able to read or change it): the Host header must be a loopback name, a request with an Origin must be on the
 * allow-list, and RPC requires `content-type: application/json`, which browsers only send cross-site after a CORS
 * preflight that foreign origins fail.
 */
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { createService, llm, schemaVersion, type CoreConfig, type FinanceService, type SecretStore, type Storage } from "@ft/core";
import { AppLock } from "./appLock";
import { Vault } from "./vault";
import { loadCoreConfig } from "./config";
import { dbPathFromEnv, fromUserCwd, loadEnv } from "./env";
import { openDatabase } from "./openDatabase";

/** Browser origins allowed to call the API: the Expo web dev server and the server's own pages, on this machine only. */
export const DEFAULT_ORIGINS = ["http://localhost:8081", "http://127.0.0.1:8081", "http://localhost:8787", "http://127.0.0.1:8787"];

const MAX_BODY = 25 * 1024 * 1024;
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon", ".svg": "image/svg+xml", ".map": "application/json", ".ttf": "font/ttf", ".woff2": "font/woff2" };

export interface AppOptions {
  origins?: readonly string[];
  /** FinanceService to expose. Without one only /api/health works. */
  service?: FinanceService;
  /** When set and enabled, RPC needs a session token from /api/lock/unlock (sent as the x-session header). */
  lock?: AppLock;
  /** Directory of the exported web app (apps/mobile/dist), served at "/". */
  webDir?: string;
}

const isLoopbackHost = (host: string | undefined) => !!host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("Request too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createApp(db: Storage, opts: AppOptions = {}): Server {
  const origins = opts.origins ?? DEFAULT_ORIGINS;
  const methods = new Set(opts.service ? Object.keys(opts.service) : []);

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin;
    // same-origin (the server's own pages, on whatever port it runs) or an allow-listed local web origin; Host is checked below
    const allowed = !!origin && (origins.includes(origin) || origin === `http://${req.headers.host}`);
    const cors: Record<string, string> = allowed ? { "access-control-allow-origin": origin!, vary: "Origin", "access-control-allow-headers": "content-type,x-session", "access-control-allow-methods": "GET,POST,OPTIONS" } : {};
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...cors, ...headers });
      res.end(JSON.stringify(body));
    };
    try {
      if (!isLoopbackHost(req.headers.host)) return send(403, { error: "forbidden host" });
      if (origin && !allowed) return send(403, { error: "forbidden origin" });
      if (req.method === "OPTIONS") {
        res.writeHead(allowed ? 204 : 403, cors);
        return void res.end();
      }
      const url = new URL(req.url ?? "/", "http://localhost");

      if (req.method === "GET" && url.pathname === "/api/health") return send(200, { ok: true, schemaVersion: await schemaVersion(db) });

      const session = req.headers["x-session"] as string | undefined;
      const json = async (): Promise<Record<string, unknown>> => {
        if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw Object.assign(new Error("content-type must be application/json"), { status: 415 });
        try { return JSON.parse(await readBody(req)) as Record<string, unknown>; } catch { throw Object.assign(new Error("invalid JSON"), { status: 400 }); }
      };

      // ---- app lock
      if (opts.lock && url.pathname.startsWith("/api/lock/")) {
        const lock = opts.lock;
        if (req.method === "GET" && url.pathname === "/api/lock/status") return send(200, { enabled: lock.enabled, locked: lock.enabled && !lock.valid(session) });
        if (req.method !== "POST") return send(404, { error: "not found" });
        try {
          const b = await json();
          const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
          if (url.pathname === "/api/lock/unlock") return send(200, { token: lock.unlock(str("passphrase")) });
          if (url.pathname === "/api/lock/lock") return void (lock.lock(), send(200, { ok: true }));
          // changing or removing the lock needs a live session as well as the current passphrase
          if (lock.enabled && !lock.valid(session)) return send(401, { error: "locked" });
          if (url.pathname === "/api/lock/set") return send(200, { token: lock.set(str("passphrase"), str("current")) });
          if (url.pathname === "/api/lock/clear") return void (lock.clear(str("current")), send(200, { ok: true }));
        } catch (e) {
          return send((e as { status?: number }).status ?? 400, { error: e instanceof Error ? e.message : String(e) });
        }
        return send(404, { error: "not found" });
      }

      if (req.method === "POST" && url.pathname === "/api/rpc") {
        if (!opts.service) return send(404, { error: "not found" });
        if (opts.lock && !opts.lock.valid(session)) return send(401, { error: "locked" });
        if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return send(415, { error: "content-type must be application/json" });
        let call: { method?: unknown; args?: unknown };
        try {
          call = JSON.parse(await readBody(req));
        } catch {
          return send(400, { error: "invalid JSON" });
        }
        if (typeof call.method !== "string" || !methods.has(call.method)) return send(404, { error: `unknown method ${String(call.method)}` });
        const args = Array.isArray(call.args) ? call.args : [];
        try {
          const result = await (opts.service as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[call.method]!(...args);
          return send(200, { result: result === undefined ? null : result });
        } catch (e) {
          return send(400, { error: e instanceof Error ? e.message : String(e) });
        }
      }

      if (req.method === "GET" && opts.webDir && !url.pathname.startsWith("/api/")) {
        const root = resolve(opts.webDir);
        let file = resolve(join(root, normalize(decodeURIComponent(url.pathname))));
        if (file !== root && !file.startsWith(root + sep)) return send(403, { error: "forbidden" });
        if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html"); // single-page app
        if (!existsSync(file)) return send(404, { error: "not found" });
        res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": file.endsWith("index.html") ? "no-store" : "public, max-age=3600" });
        return void res.end(readFileSync(file));
      }
      send(404, { error: "not found" });
    } catch (e) {
      send(500, { error: e instanceof Error ? e.message : "error" });
    }
  });
}

/** Copy the database file next to itself before a bulk import; keeps the newest 5. */
export async function backupBeforeImport(db: Storage, dbPath: string, now = new Date()): Promise<string> {
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const out = join(dirname(dbPath), `${dbPath.split(sep).pop()!.replace(/\.db$/, "")}.pre-import-${stamp}.db`);
  if (!existsSync(out)) await db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  const old = readdirSync(dirname(dbPath)).filter((f) => f.includes(".pre-import-")).sort().slice(0, -5);
  for (const f of old) unlinkSync(join(dirname(dbPath), f));
  return out;
}

export function buildService(db: Storage, dbPath: string, cfg: CoreConfig, secrets?: SecretStore): FinanceService {
  return createService(db, { cfg, secrets, plaid: true, llm: new llm.LlmClient(cfg), onBeforeImport: async () => void (await backupBeforeImport(db, dbPath)) });
}

async function main() {
  loadEnv();
  const dbPath = dbPathFromEnv();
  const db = await openDatabase(dbPath);
  const cfg = loadCoreConfig();
  const port = Number(process.env.FT_SERVER_PORT || 8787);
  const origins = process.env.FT_WEB_ORIGINS ? process.env.FT_WEB_ORIGINS.split(",").map((o) => o.trim()) : DEFAULT_ORIGINS;
  const webDir = process.env.FT_WEB_DIR ? fromUserCwd(process.env.FT_WEB_DIR) : fromUserCwd("apps/mobile/dist");
  const vault = new Vault(dirname(dbPath));
  const idle = Number(process.env.FT_LOCK_IDLE_MINUTES);
  const lock = new AppLock(dirname(dbPath), vault, Number.isFinite(idle) && idle > 0 ? { idleMs: idle * 60_000 } : {});
  createApp(db, { origins, lock, service: buildService(db, dbPath, cfg, vault), webDir: existsSync(webDir) ? webDir : undefined }).listen(port, "127.0.0.1", () => {
    console.log(`Finance Tracker server on http://127.0.0.1:${port}  (database: ${dbPath})`);
    if (existsSync(webDir)) console.log(`Serving the web app from ${webDir}`);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
