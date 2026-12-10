# Finance Tracker

A local personal-finance app: import bank CSVs, categorize them (rules + a small on-device model + an optional LM Studio
fallback), track budgets, paychecks and shared expenses with a roommate, and ask an assistant questions about your money.
Your data stays on your machine; the only network call is to your own LM Studio server.

Expo (React Native) + TypeScript, with a small local Node server holding a SQLite file. It runs in the browser on your
computer and as an Android app. The earlier Python/Streamlit version is frozen at the `python-v1` git tag.

## Run it
```bash
scripts/finance-tracker.sh install-launcher   # once: adds "Finance Tracker" (with a Stop action) to the application menu
scripts/finance-tracker.sh                    # start in the background and open http://127.0.0.1:8787 (also: stop, status, restart, logs)
npm start          # or: build the web app and serve it in this terminal
npm run dev        # development: Expo dev server on :8081 + the server on :8787
```
The launcher rebuilds the web app when the source is newer than the last build, and writes to `data/server.log`.
Settings go in `.env` (copy `.env.example`). The database defaults to `data/app.db`; everything under `data/` is git-ignored.

Bring data over from the old Python app once (it never modifies the original):
```bash
npm run import-legacy -w @ft/server -- path/to/finance.db
```

Start LM Studio's server (Developer tab) for the assistant and for categorizing rows the model is unsure about; the app
works without it, and uncertain rows simply go to the review queue.

## Develop
```bash
npm run typecheck && npm test                      # unit tests (core logic, server)
npm run build:web && python tests/e2e_web.py       # browser end-to-end test (pip install -r tests/requirements.txt; python -m playwright install chromium)
```
Layout: `packages/core` (all logic, no platform imports), `packages/server` (Node SQLite + RPC), `apps/mobile` (screens).
`docs/decisions.md` records why things are the way they are; `CLAUDE.md` has the working rules.
