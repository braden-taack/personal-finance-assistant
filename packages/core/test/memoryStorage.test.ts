import { createMemoryStorage, storageConformance } from "../src/testing";

storageConformance("in-memory (sql.js)", () => createMemoryStorage());
