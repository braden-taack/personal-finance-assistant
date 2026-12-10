/** Minimal RFC 4180 CSV reader (quotes, escaped quotes, CRLF, BOM). Everything stays a string, like read_csv(dtype=str). */

export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const endRow = () => {
    row.push(field);
    field = "";
    // pandas skips fully blank lines
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else field += c;
    i++;
  }
  if (field !== "" || row.length) endRow();
  return rows;
}

export interface CsvTable {
  columns: string[];
  rows: Record<string, string>[];
}

/** Header row + records. Repeated headers get ".1", ".2" suffixes (as pandas does); short rows are padded with "". */
export function readCsv(text: string): CsvTable {
  const [header = [], ...body] = parseCsv(text);
  const seen = new Map<string, number>();
  const columns = header.map((h) => {
    const n = seen.get(h) ?? 0;
    seen.set(h, n + 1);
    return n === 0 ? h : `${h}.${n}`;
  });
  const rows = body.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] ?? ""])));
  return { columns, rows };
}
