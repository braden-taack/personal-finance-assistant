/** The web session token from /api/lock/unlock. Kept for the tab only (sessionStorage), never in localStorage. */
const KEY = "ft_session";
export function getSession(): string | null {
  try { return sessionStorage.getItem(KEY); } catch { return null; }
}
export function setSession(token: string | null): void {
  try { if (token) sessionStorage.setItem(KEY, token); else sessionStorage.removeItem(KEY); } catch { /* private mode: lock still works per page load */ }
}
