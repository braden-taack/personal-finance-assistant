# Decisions

Newest last. Each entry: what was decided, why, and anything the owner should know.

## 2026-11-25: Conversion approach (from the plan)
- Convert `main` to React Native (Expo + TypeScript) in small commits; `python-v1` freezes the Python app.
- Local use runs on Expo web plus a small local Node server with SQLite. Browser-only storage is a fallback.
  Why: Expo SQLite on web is alpha, and a real file on disk plus a server is the safest place for data and later Plaid tokens.
- iOS is a later, separate branch (`release/ios`), started only on the owner's say-so.

## 2026-12-10: M0 safeguards
- `python-v1` already existed on the remote, pointing at `58ec68a` (the same commit main was at). Kept it as is, as a
  lightweight tag, and did not force anything.
- `docs/PLAN.md` is not in the repo: the file lives in git-ignored `data/docs/PLAN.md`, and the repo is public. The plan
  has personal details (banks, preferences), so it stays local. `CLAUDE.md` summarizes the rules.
- History audit: no databases, bank exports, `.env` files or credential-like strings in any commit.
- Existing Python tests (`smoke_test.py`, `tests/agent_test.py`) use throwaway DBs, so CI runs them while the Python app
  exists. They are the behavior spec for the port.
- `.gitignore` widened to cover `.env*` (except `.env.example`), CSV/OFX/QFX/XLSX exports, `node_modules`, build output.
- Node is not installed on this machine, so the TypeScript job in CI is guarded and does nothing until a
  `package.json` exists (M1). See the M0 report.
