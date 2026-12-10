/** Ported from smoke_test.py sections 4 (bank-confirmed import), 5 (duplicates) and 6 (Numbers export). */
import { beforeEach, describe, expect, it } from "vitest";
import { getBank, importer, insertTransactions, migrate, setShared, fetchTransactions, type Storage } from "../src";
import { createMemoryStorage } from "../src/testing";

const { readCsv, parseCsv, guessMapping, guessBank, savedMappingFits, normalize, flagTransfers, findDuplicates } = importer;
const TODAY = "2026-10-15";
let s: Storage;
beforeEach(async () => {
  s = await createMemoryStorage();
  await migrate(s, { today: TODAY });
});

describe("CSV reader", () => {
  it("handles quotes, escaped quotes, embedded commas/newlines, CRLF, BOM and blank lines", () => {
    const text = '﻿Date,Description,Amount\r\n2026-10-01,"WHOLE FOODS, #999",54.10\r\n\r\n2026-10-02,"He said ""hi""\nthere",5\r\n2026-10-03,short';
    const { columns, rows } = readCsv(text);
    expect(columns).toEqual(["Date", "Description", "Amount"]);
    expect(rows).toEqual([
      { Date: "2026-10-01", Description: "WHOLE FOODS, #999", Amount: "54.10" },
      { Date: "2026-10-02", Description: 'He said "hi"\nthere', Amount: "5" },
      { Date: "2026-10-03", Description: "short", Amount: "" },
    ]);
  });
  it("renames repeated headers like pandas and keeps values as strings", () => {
    const { columns, rows } = readCsv("a,a,a\n1,02,3.50");
    expect(columns).toEqual(["a", "a.1", "a.2"]);
    expect(rows[0]).toEqual({ a: "1", "a.1": "02", "a.2": "3.50" });
    expect(parseCsv("")).toEqual([]);
    expect(readCsv("only,header").rows).toEqual([]);
  });
});

describe("Capital One (debit/credit) import", () => {
  const csv = [
    "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit",
    "2026-10-01,2026-10-02,1234,WHOLE FOODS #999,Merchandise,54.10,",
    "2026-10-02,2026-10-03,1234,CAPITAL ONE AUTOPAY PYMT,Payment/Credit,,500.00",
    "2026-10-03,2026-10-04,1234,ZZZ UNKNOWN VENDOR,Other,33.00,",
    "2026-10-04,2026-10-05,1234,WHOLE FOODS REFUND,Merchandise,,10.00",
  ].join("\n");

  it("guesses the mapping, the bank, normalizes debit - credit, and flags the autopay", async () => {
    const { columns, rows } = readCsv(csv);
    const guess = guessMapping(columns);
    expect(guess).toMatchObject({ debit: "Debit", credit: "Credit", amount: null, date: "Transaction Date", description: "Description" });
    const [bank, why] = await guessBank(s, "capital_one_2026-10.csv", columns, rows, guess);
    expect(bank).toBe("C1");
    expect(why).toBe("filename");
    // unknown filename + no Bank column falls back to the one saved mapping that fits
    expect((await guessBank(s, "export.csv", columns, rows, guess))[0]).toBe("C1");

    const saved = (await getBank(s, "C1"))!;
    expect(savedMappingFits(saved.mapping, columns)).toBe(true);
    const clean = await normalize(s, rows, saved.mapping, "C1", saved.charges_negative, TODAY);
    expect(clean.every((r) => r.bank === "C1")).toBe(true);
    expect(clean.map((r) => r.amount)).toEqual([54.1, -500, 33, -10]); // debit - credit; refund negative
    expect(flagTransfers(clean)).toEqual([1]); // autopay flagged
    expect(clean.every((r) => r.category === null)).toBe(true); // C1's own categories aren't ours
    expect(clean[0]!.date).toBe("2026-10-01");
  });
});

describe("Fidelity: negative = spending", () => {
  it("flips signs, flags a real transfer but not savings moves", async () => {
    const { columns, rows } = readCsv(["Date,Name,Amount", "10/05/2026,Investing Transfer,-1000.00", "10/06/2026,Savings Transfer,-500.00", "10/07/2026,TRANSFER FROM BROKERAGE,250.00"].join("\n"));
    const fid = (await getBank(s, "FIDELITY"))!;
    expect(guessMapping(columns)).toMatchObject({ date: "Date", description: "Name", amount: "Amount" });
    const clean = await normalize(s, rows, fid.mapping, "FIDELITY", fid.charges_negative, TODAY);
    expect(clean.map((r) => r.amount)).toEqual([1000, 500, -250]);
    expect(clean.map((r) => r.date)).toEqual(["2026-10-05", "2026-10-06", "2026-10-07"]);
    expect(flagTransfers(clean)).toEqual([2]);
  });
});

describe("bank guessing", () => {
  it("prefers a Bank column's most common valid value, then filename, then gives up", async () => {
    const cols = ["Date", "Bank", "Description", "Amount"];
    const rows = [{ Bank: "AMEX" }, { Bank: "discover" }, { Bank: "DISCOVER" }, { Bank: "CHASE" }].map((r) => ({ Date: "", Description: "", Amount: "", ...r }));
    expect(await guessBank(s, "x.csv", cols, rows, { bank: "Bank" })).toEqual(["DISCOVER", "most common value in the 'Bank' column"]);
    expect((await guessBank(s, "my-AMEX_oct.csv", ["a"], [], {}))[0]).toBe("AMEX");
    expect((await guessBank(s, "c1.csv", ["a"], [], {}))[0]).toBe("C1");
    expect((await guessBank(s, "discoverable.csv", ["a"], [], {}))[0]).toBeNull(); // hint must be a whole word
    expect(await guessBank(s, "export.csv", ["a", "b"], [], {})).toEqual([null, "could not tell — please choose"]);
  });
  it("prefers the single signed column when a file has amount, debit and credit", () => {
    expect(guessMapping(["Date", "Description", "Amount", "Debit", "Credit"])).toMatchObject({ amount: "Amount", debit: null, credit: null });
  });
});

describe("same-bank duplicate detection", () => {
  const base = { date: "2026-10-01", bank: "C1", description: "WHOLE FOODS #999", amount: 54.1 };
  beforeEach(async () => {
    await insertTransactions(s, [{ date: "2026-10-01", bank: "AMEX", description: "WHOLE FOODS #999", amount: 54.1, category: "Groceries", cat_source: "manual" }], "dupseed");
  });

  it("ignores a different bank, finds exact matches in the DB, and exact repeats within the file", async () => {
    expect(await findDuplicates(s, [base])).toEqual([]); // same amount/date but C1 vs AMEX
    const d = await findDuplicates(s, [{ ...base, bank: "AMEX" }]);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ exact: true, match_source: "db", score: 1, days_apart: 0 });

    const inFile = await findDuplicates(s, [base, base, { ...base, bank: "DISCOVER" }]);
    expect(inFile.map((x) => [x.new_idx, x.match_source])).toEqual([[1, "file"]]); // the DISCOVER copy is not a duplicate
  });

  it("flags a shifted date + reworded description as a fuzzy (non-exact) match, and ignores far-apart dates", async () => {
    const fuzzy = { ...base, bank: "AMEX", date: "2026-10-04", description: "Whole Foods Market NYC" };
    const d = await findDuplicates(s, [fuzzy]);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ exact: false, days_apart: 3, match_source: "db" });
    expect(await findDuplicates(s, [{ ...fuzzy, date: "2026-10-20" }])).toEqual([]);
  });

  it("skips rows without a date, requires equal amounts, and treats a blank legacy bank as matching any bank", async () => {
    expect(await findDuplicates(s, [{ ...base, bank: "AMEX", date: null }])).toEqual([]);
    expect(await findDuplicates(s, [{ ...base, bank: "AMEX", amount: 54.11 }])).toEqual([]);
    await insertTransactions(s, [{ date: "2026-10-01", bank: null, description: "LEGACY ROW", amount: 7, category: "Gas" }], "legacy");
    expect(await findDuplicates(s, [{ date: "2026-10-01", bank: "DISCOVER", description: "legacy row", amount: 7 }])).toHaveLength(1);
  });

  it("honours the configured window and similarity", async () => {
    const row = { ...base, bank: "AMEX", date: "2026-10-04" };
    expect(await findDuplicates(s, [row], { dupDateWindowDays: 2, dupDescSimilarity: 0.6 })).toEqual([]);
    expect(await findDuplicates(s, [{ ...row, description: "totally different" }], { dupDateWindowDays: 5, dupDescSimilarity: 0.95 })).toEqual([]);
  });
});

describe("Numbers export (Date, Bank, Description, Category, Amount)", () => {
  const csv = [
    "Date,Bank,Description,Category,Amount,Shared,Settled",
    'Oct 8 2026,AMEX,TRADER JOES 552,groceries,$62.40,1,1',
    ",DISCOVER,SHELL OIL 5521,Gas,$41.00,,1",
    "10/09/2026,CHASE,NETFLIX.COM,Coffee,$15.49,0,",
    '2026-10-10,,GOLF GALAXY,Golf,"$1,200.00",yes,',
  ].join("\n");

  it("keeps blank dates, validates banks per row, matches categories case-insensitively, and reads Shared/Settled", async () => {
    const { columns, rows } = readCsv(csv);
    const nm = guessMapping(columns);
    expect(nm).toMatchObject({ bank: "Bank", amount: "Amount", shared: "Shared", settled: "Settled" });
    const c = await normalize(s, rows, nm, "AMEX", false, TODAY);
    expect(c).toHaveLength(4); // blank date kept, not dropped
    expect(c.map((r) => r.date_missing)).toEqual([0, 1, 0, 0]);
    expect(c.map((r) => r.date)).toEqual(["2026-10-08", null, "2026-10-09", "2026-10-10"]);
    expect(c.map((r) => r.bank)).toEqual(["AMEX", "DISCOVER", "AMEX", "AMEX"]);
    expect(c.map((r) => r.bank_invalid)).toEqual([0, 0, 1, 1]); // CHASE / blank fall back to the confirmed bank
    expect(c.map((r) => r.category)).toEqual(["Groceries", "Gas", null, "Golf"]);
    expect(c[2]!.category_raw).toBe("Coffee"); // unknown category text kept for display
    expect(c.map((r) => r.amount)).toEqual([62.4, 41, 15.49, 1200]);
    expect(c.map((r) => r.shared)).toEqual([1, 0, 0, 1]);
    expect(c.map((r) => r.shared_settled)).toEqual([1, 0, 0, 0]); // settled only counts on shared rows
    expect(c.map((r) => r.shared_settled_date)).toEqual([TODAY, null, null, null]);
  });

  it("works without the optional columns", async () => {
    const { columns, rows } = readCsv(csv);
    const nm = { ...guessMapping(columns), shared: null, settled: null };
    expect((await normalize(s, rows, nm, "AMEX", false, TODAY)).reduce((a, r) => a + r.shared, 0)).toBe(0);
  });

  it("drops rows with an unreadable amount or blank description, and rejects an unusable mapping", async () => {
    const { rows } = readCsv("Date,Description,Amount\n2026-10-01,ok,5\n2026-10-02,,6\n2026-10-03,bad amount,abc\n2026-10-04,(refund),(5.00)");
    const out = await normalize(s, rows, { date: "Date", description: "Description", amount: "Amount" }, "AMEX");
    expect(out.map((r) => [r.description, r.amount])).toEqual([["ok", 5], ["(refund)", -5]]);
    await expect(normalize(s, rows, { date: "Date", description: "Description" }, "AMEX")).rejects.toThrow(/amount/);
    await expect(normalize(s, rows, { amount: "Amount" }, "AMEX")).rejects.toThrow(/date/);
  });

  it("an imported shared row can then be marked and found in the DB", async () => {
    await insertTransactions(s, [{ date: "2026-10-10", description: "x", amount: 1 }], "b");
    const id = (await fetchTransactions(s))[0]!.id;
    await setShared(s, [id], true);
    expect((await fetchTransactions(s))[0]!.shared).toBe(1);
  });
});
