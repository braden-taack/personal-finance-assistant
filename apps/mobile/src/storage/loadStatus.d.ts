import type { AppStatus } from "./status";

/** M1 status check only. Implemented per platform: loadStatus.web.ts (local server) and loadStatus.native.ts (device). */
export declare function loadStatus(): Promise<AppStatus>;
