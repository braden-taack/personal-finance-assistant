/** Dates are ISO strings (yyyy-mm-dd) everywhere in core, so they sort and compare as text. */

export const monthOf = (isoDate: string): string => isoDate.slice(0, 7);

/** Inclusive bounds covering a whole month, matching db.month_bounds ("-31" is fine for text comparison). */
export const monthBounds = (month: string): [string, string] => [`${month}-01`, `${month}-31`];

export function daysBetween(a: string, b: string): number {
  const t = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  return Math.round((t(a) - t(b)) / 86_400_000);
}

export function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)));
  return d.toISOString().slice(0, 10) === s;
}

/** Months a year view aggregates: all twelve, or up to `today`'s month for the current year. */
export function monthsOfYear(year: number, today: string): string[] {
  const last = year === +today.slice(0, 4) ? +today.slice(5, 7) : 12;
  return Array.from({ length: last }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
}
