/** Small local API server. Binds to localhost only. More endpoints arrive with the screens (M3). */
import { createServer, type Server } from "node:http";
import { schemaVersion, type Storage } from "@ft/core";
import { dbPathFromEnv, loadEnv } from "./env";
import { openDatabase } from "./openDatabase";

/** Browser origins allowed to call the API: the Expo web dev server and its static preview, on this machine only. */
export const DEFAULT_ORIGINS = [
  "http://localhost:8081", "http://127.0.0.1:8081", "http://localhost:8787", "http://127.0.0.1:8787",
];

export function createApp(db: Storage, allowedOrigins: readonly string[] = DEFAULT_ORIGINS): Server {
  return createServer(async (req, res) => {
    const origin = req.headers.origin;
    const cors: Record<string, string> =
      origin && allowedOrigins.includes(origin)
        ? { "access-control-allow-origin": origin, vary: "Origin", "access-control-allow-headers": "content-type,authorization" }
        : {};
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", ...cors });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(origin && cors["access-control-allow-origin"] ? 204 : 403, cors);
        return void res.end();
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/api/health") {
        return send(200, { ok: true, schemaVersion: await schemaVersion(db) });
      }
      send(404, { error: "not found" });
    } catch (e) {
      send(500, { error: e instanceof Error ? e.message : "error" });
    }
  });
}

async function main() {
  loadEnv();
  const db = await openDatabase(dbPathFromEnv());
  const port = Number(process.env.FT_SERVER_PORT || 8787);
  const origins = process.env.FT_WEB_ORIGINS ? process.env.FT_WEB_ORIGINS.split(",").map((o) => o.trim()) : DEFAULT_ORIGINS;
  createApp(db, origins).listen(port, "127.0.0.1", () => console.log(`Finance Tracker server on http://127.0.0.1:${port}`));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
