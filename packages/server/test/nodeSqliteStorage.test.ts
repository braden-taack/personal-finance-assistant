import { storageConformance } from "@ft/core/testing";
import { openNodeSqlite } from "../src/nodeSqliteStorage";

storageConformance("node:sqlite", async () => openNodeSqlite(":memory:"));
