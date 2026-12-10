/** "-$1,234.50" / "$1,234.50", as in the Python app. */
export function money(x: number): string {
  const body = Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return x < -0.004 ? `-$${body}` : `$${body}`;
}

export function compactMoney(v: number): string {
  if (v < 0) return `-${compactMoney(-v)}`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

export const monthLabel = (m: string) => new Date(`${m}-15T12:00:00`).toLocaleDateString("en-US", { month: "short", year: "numeric" });
export const parseAmount = (t: string): number => Number(t.replace(/[$,\s]/g, ""));
