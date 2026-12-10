import { existsSync } from "node:fs";
import { resolve } from "node:path";

/** Directory the user ran npm from. `npm -w` runs scripts inside the package folder, so plain cwd would be wrong. */
export const userCwd = () => process.env.INIT_CWD || process.cwd();
export const fromUserCwd = (p: string) => resolve(userCwd(), p);

/** Load .env from the user's directory into process.env (existing variables win). */
export function loadEnv(file = ".env"): void {
  const path = fromUserCwd(file);
  if (existsSync(path)) process.loadEnvFile(path);
}

export const dbPathFromEnv = () => fromUserCwd(process.env.FT_DB_PATH || "data/finance.db");
