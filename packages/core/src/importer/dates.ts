import { isIsoDate } from "../dates";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const monthIndex = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
const p2 = (n: number) => String(n).padStart(2, "0");

/** Two-digit years follow dateutil: the century that lands within 50 years of the current year (in 2026: 00-75 -> 2000s). */
function fullYear(y: string, refYear: number): number {
  if (y.length === 4) return +y;
  let year = Math.floor(refYear / 100) * 100 + +y;
  if (year >= refYear + 50) year -= 100;
  else if (year < refYear - 50) year += 100;
  return year;
}

function build(y: number, m: number, d: number): string | null {
  const iso = `${String(y).padStart(4, "0")}-${p2(m)}-${p2(d)}`;
  return isIsoDate(iso) ? iso : null;
}

/**
 * Parse the date formats bank exports use into yyyy-mm-dd, or null. Mirrors pandas' `format="mixed"`:
 * ISO (with optional time), yyyy/mm/dd, m/d/y (month first; day first only when that is the only valid reading),
 * "Oct 8, 2026", "8 Oct 2026", "5th Oct 2026", "Monday, Oct 5, 2026" and compact yyyymmdd. Deliberately rejected even
 * though pandas accepts them: a bare year ("2026" -> Jan 1) and day/month with no year ("10/05" -> year 1).
 */
export function parseFlexibleDate(raw: string, refYear: number = new Date().getFullYear()): string | null {
  // a leading weekday ("Monday, Oct 5, 2026") carries no information
  const s = raw.trim().replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i, "");
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/))) return build(+m[1]!, +m[2]!, +m[3]!);
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/))) return build(+m[1]!, +m[2]!, +m[3]!);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[T ].*)?$/))) {
    const a = +m[1]!;
    const b = +m[2]!;
    const y = fullYear(m[3]!, refYear);
    return build(y, a, b) ?? (a > 12 && b <= 12 ? build(y, b, a) : null);
  }
  if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:\s.*)?$/)) && monthIndex(m[1]!) > 0) {
    return build(+m[3]!, monthIndex(m[1]!), +m[2]!);
  }
  if ((m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s-]([A-Za-z]{3,9})\.?,?[\s-](\d{2}|\d{4})(?:\s.*)?$/)) && monthIndex(m[2]!) > 0) {
    return build(fullYear(m[3]!, refYear), monthIndex(m[2]!), +m[1]!);
  }
  return null;
}
