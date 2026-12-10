import type { FinanceService } from "@ft/core";

/** The data service for this platform: HTTP to the local server on web, in-process over SQLite on Android. */
export declare function createApi(): Promise<FinanceService>;
