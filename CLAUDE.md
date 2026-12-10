# Finance Tracker: conversion rules

This repo is being converted from a Python/Streamlit app to React Native (Expo, TypeScript) directly on `main`.
The full plan is `docs/PLAN.md`. Read it before starting a phase. Log decisions in `docs/decisions.md`.

## Rules
1. `python-v1` is the tag that freezes the Python app. Do not delete Python files until the owner approves the parity check.
2. Convert `main` directly, in small commits. Every commit builds and passes tests.
3. Never commit secrets, `finance.db`, `data/`, or bank exports. Use env vars and `.env.example`. The repo is public.
4. TypeScript everywhere. Shared logic lives in `packages/core` with no platform imports (no Node, Expo or DOM APIs).
5. Storage sits behind a `Storage` interface with three adapters: Node SQLite, Expo SQLite, in-memory (tests).
6. Local use = Expo web + a small local Node server with SQLite. Browser-only storage is a fallback, not the default.
7. Port behavior, not code. Write tests from the Python behavior first (`smoke_test.py`, `tests/agent_test.py` are the spec),
   then port. Replace scikit-learn with rules plus a small TypeScript model.
8. No iOS work and no `release/ios` branch until the owner says so.
9. After M1, independent tracks (M2 logic, screens shell, assistant tools; M5a-e) use separate git worktrees.

## Order and stops
M0 safeguards and CI, M1 scaffold + schema matching `db.py` v1-v7 + importer for the owner's `finance.db`,
M2 importer/pipeline/categorizer/reports/LM Studio client, M3 screens.
**STOP for the owner's parity check against `python-v1`.**
M4 agent and tools, M5a-e (categorizer engines, analyst toolkit, product catalog + weekly refresh, optional Plaid,
secure storage + app lock). **STOP and ask about iOS.**

Definition of done per phase: tests pass, app starts with one command, a note in `docs/decisions.md`.

## Python app (until retired)
`./run.sh` starts it. Tests: `python smoke_test.py` and `python tests/agent_test.py` (throwaway DBs, no LM Studio needed).

## Commands (TypeScript app)
Node 22 via fnm (`eval "$(fnm env)"`). `npm install`, `npm start` (build web app + serve it at :8787), `npm run dev` (server + Expo dev server), `npm run typecheck`, `npm test`.
Browser e2e (by hand): `npm run build:web && .venv/bin/python tests/e2e_web.py`.
Import the Python database once: `npm run import-legacy -w @ft/server -- data/finance.db`. The TypeScript app uses
`data/app.db` by default and must never write `data/finance.db` while the Python app is still in use.
Add Expo packages with `npx expo install <pkg>` from `apps/mobile`. New paths in CLI code resolve from `INIT_CWD`.
