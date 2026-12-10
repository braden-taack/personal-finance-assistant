/** The whole M2 path in one go: CSV text -> normalize -> transfer/duplicate checks -> categorize -> insert -> reports. */
import { beforeEach, describe, expect, it } from "vitest";
import {
  categorize, DEFAULT_CONFIG, fetchReviewQueue, fetchTransactions, getBank, importer, insertTransactions, llm, migrate,
  reports, type Storage,
} from "../src";
import { createMemoryStorage } from "../src/testing";

let s: Storage;
beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: "2026-10-15" });
});

describe("import flow", () => {
  it("imports a Capital One file end to end, and importing it again flags every row as an exact duplicate", async () => {
    // history to learn from
    const hist = Object.entries({ Groceries: ["WHOLE FOODS #1", "TRADER JOES 5", "KROGER 09", "ALDI 8", "SAFEWAY 2"], Gas: ["SHELL OIL 1", "EXXON 99", "BP GAS 11", "SPEEDWAY 4", "MARATHON 7"] })
      .flatMap(([category, names]) => [...names, ...names].map((description, j) => ({ date: `2026-0${1 + (j % 9)}-05`, bank: "C1", description, amount: 10 + j, category, cat_source: "manual" })));
    await insertTransactions(s, hist, "history");
    await categorize.trainClassifier(s);
    const ml = (await categorize.loadClassifier(s))!;
    const offline = new llm.LlmClient(DEFAULT_CONFIG, async () => { throw new Error("offline"); });

    const csv = [
      "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit",
      "2026-10-01,2026-10-02,1234,WHOLE FOODS #999,Merchandise,54.10,",
      "2026-10-02,2026-10-03,1234,CAPITAL ONE AUTOPAY PYMT,Payment/Credit,,500.00",
      "2026-10-03,2026-10-04,1234,ZZZ UNKNOWN VENDOR,Other,33.00,",
    ].join("\n");
    const run = async () => {
      const { columns, rows } = importer.readCsv(csv);
      const bank = (await getBank(s, "C1"))!;
      const clean = await importer.normalize(s, rows, bank.mapping, "C1", bank.charges_negative, "2026-10-15");
      const transfers = importer.flagTransfers(clean);
      const dupes = await importer.findDuplicates(s, clean);
      return { columns, clean, transfers, dupes };
    };

    const first = await run();
    expect(first.transfers).toEqual([1]);
    expect(first.dupes).toEqual([]);
    const keep = first.clean.filter((_, i) => !first.transfers.includes(i)); // the user chose to skip the autopay row
    const { rows: out } = await categorize.categorizeRows(s, keep, { ml, llm: offline });
    expect(out.map((o) => [o.row.description, o.category, o.cat_source, o.needs_review])).toEqual([
      ["WHOLE FOODS #999", "Groceries", "ml", 0],
      ["ZZZ UNKNOWN VENDOR", expect.anything(), expect.anything(), 1], // unfamiliar: ends up in the review queue
    ]);
    await insertTransactions(s, out.map((o) => ({ date: o.row.date!, bank: o.row.bank, description: o.row.description, amount: o.row.amount, category: o.category, cat_source: o.cat_source, cat_confidence: o.cat_confidence, needs_review: o.needs_review })), "import-1");
    expect((await fetchReviewQueue(s)).map((r) => r.description)).toEqual(["ZZZ UNKNOWN VENDOR"]);

    // the same file again: each non-transfer row is an exact duplicate of what is now in the database
    const again = await run();
    expect(again.dupes.map((d) => [again.clean[d.new_idx]!.description, d.exact, d.match_source])).toEqual([
      ["WHOLE FOODS #999", true, "db"], ["ZZZ UNKNOWN VENDOR", true, "db"],
    ]);

    // and the money shows up in the reports
    const rows = await reports.summaryByCategory(s, ["2026-10"]);
    // the review-queue row keeps its pre-filled guess, so it counts until a human corrects it (same as the Python app)
    expect(rows.find((r) => r.category === "Groceries")!.actual).toBeGreaterThanOrEqual(54.1);
    expect(rows.find((r) => r.category === "Total")!.actual).toBe(87.1);
    expect((await fetchTransactions(s, { start: "2026-10-01" })).map((t) => t.bank)).toEqual(["C1", "C1"]);
  });
});
