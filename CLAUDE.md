# Finance Tracker

Expo (React Native) + TypeScript app on `main`: `packages/core` (all logic), `packages/server` (Node SQLite + RPC),
`apps/mobile` (screens). The earlier Python/Streamlit app was retired on 2026-12-10 after the owner approved the parity
check; it is frozen at the `python-v1` tag (`git show python-v1:<file>`). The full plan is `docs/PLAN.md` (git-ignored on
purpose: the repo is public and the plan has personal details). Log decisions in `docs/decisions.md`.

## Rules
1. Small commits; every commit builds and passes tests (`npm run typecheck && npm test`).
2. Never commit secrets, `finance.db`/`app.db`, `data/`, bank exports or `docs/PLAN.md`. Use env vars and `.env.example`. The repo is public.
3. TypeScript everywhere. Shared logic lives in `packages/core` with no platform imports (no Node, Expo or DOM APIs).
4. Storage sits behind the `Storage` interface (Node SQLite, Expo SQLite, in-memory for tests).
5. Local use = Expo web + the local Node server with SQLite. Browser-only storage is a fallback, not the default.
6. Numbers must stay identical to the retired Python app (rounding and summation helpers in `packages/core/src/text.ts`).
   Verify new calculations against `python-v1` on a *copy* of real data in a scratch directory, and delete the copy afterwards.
7. iOS work lives on `release/ios` only.
8. Independent tracks use separate git worktrees.

## Status
M0-M5 are all done (M5: a categorizer engines, e secure storage + app lock, b analyst toolkit, c product catalog, d optional Plaid).
iOS work happens on `release/ios` (see docs/ios.md); the owner approved starting it on 2026-12-10. Don't merge it to main without being asked.
Definition of done per phase: tests pass, the app starts with one command, a note in `docs/decisions.md`.

## Commands
Node 22 via fnm (`eval "$(fnm env)"`). `npm install`, `npm start` (build web app + serve it at :8787), `npm run dev`
(server + Expo dev server), `npm run typecheck`, `npm test`. Browser e2e (by hand):
`npm run build:web && .venv/bin/python tests/e2e_web.py` (`pip install -r tests/requirements.txt`).
Desktop launcher: `scripts/finance-tracker.sh [start|stop|status|install-launcher]`. Retrain the categorizer: `npm run retrain -w @ft/server`.
Import the old Python database once: `npm run import-legacy -w @ft/server -- <finance.db>`. The app uses `data/app.db`.
Add Expo packages with `npx expo install <pkg>` from `apps/mobile`. CLI paths resolve from `INIT_CWD`.
Never `pkill -f` with a pattern that appears in the same command; never `rm` a bare `$VAR/...` (use `"${VAR:?}"`).
