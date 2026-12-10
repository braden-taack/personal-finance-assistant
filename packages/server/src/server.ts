/** Small local API server. Binds to localhost only. More endpoints arrive with the screens (M3). */
import { createServer, type Server } from "node:http";
import { schemaVersion, type Storage } from "@ft/core";
import { dbPathFromEnv, loadEnv } from "./env";
import { openDatabase } from "./openDatabase";

export function createApp(db: Storage): Server {
  return createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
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
  createApp(db).listen(port, "127.0.0.1", () => console.log(`Finance Tracker server on http://127.0.0.1:${port}`));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
