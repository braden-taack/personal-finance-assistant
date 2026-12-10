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
- The plan was first found in git-ignored `data/docs/PLAN.md`; the owner moved it to `docs/PLAN.md` (the intended place).
  The repo is public and the plan has personal details, so whether to commit it is an open question for the owner.
- History audit: no databases, bank exports, `.env` files or credential-like strings in any commit.
- Existing Python tests (`smoke_test.py`, `tests/agent_test.py`) use throwaway DBs, so CI runs them while the Python app
  exists. They are the behavior spec for the port.
- `.gitignore` widened to cover `.env*` (except `.env.example`), CSV/OFX/QFX/XLSX exports, `node_modules`, build output.
- Node 22 installed through fnm under `~/.local/share/fnm` (no shell profile changes). CI's TypeScript job is guarded
  and starts running once a root `package.json` exists (M1).

## 2026-12-10: M1 foundation
- Monorepo: npm workspaces (`packages/*`, `apps/*`), ESM, TypeScript strict. Workspace packages point `main` at their
  `src/*.ts`, so there is no build step: Metro (Expo), tsx (Node) and Vitest all read TypeScript directly.
- Pinned TypeScript 5.9 and Vitest 3 (the versions I know well) rather than the newest majors.
- `Storage` is async (`exec/run/all/get/transaction`) so the Expo SQLite adapter, which is async, fits. Values are
  `string | number | null`; booleans are 0/1 as in Python.
- In-memory test adapter is sql.js (WASM SQLite) in `@ft/core/testing`, so core tests need no Node-only API. It is
  exported from a separate subpath so the app bundle never pulls in the WASM.
- Money stays `REAL` in the schema, exactly like `db.py`, so a Python `finance.db` is directly compatible. Rounding to
  cents happens in code (M2). Revisit only if float drift shows up in parity checks.
- Migrations v1-v7 are a line-by-line port of `db.py`, including `PRAGMA user_version` and the pre-upgrade backup hook
  (the Node server writes `<name>.pre-v<N>-backup.db`, as Python did). Seed dates use an injectable "today".
- Node SQLite adapter uses the built-in `node:sqlite` (stable enough for a local single-user app, prints an
  "experimental" warning), so there is no native module to compile. If it ever breaks, swap in `better-sqlite3`
  behind the same `Storage` interface.
- Because the TS schema equals `db.py`'s, the legacy import is a table-by-table copy that keeps ids. Run against the
  owner's real `data/finance.db` (read only, scratch target): all 7 tables identical row for row (4016 transactions,
  1320 budgets, 2768 paychecks), table DDL byte-identical, source checksum unchanged. The importer always works on a
  copy of the source and upgrades the copy if it is below v7.
- npm workspace scripts run inside the package folder, so server paths resolve from `INIT_CWD` (where you ran npm).
- Run the import: `npm run import-legacy -w @ft/server -- data/finance.db --target data/app.db`.
- The TypeScript app's database defaults to `data/app.db`, never `data/finance.db`, so the Python app and the new app
  cannot write the same file before the parity check.
- Expo app lives in `apps/mobile` (SDK 58, React Native 0.88, expo-router not added yet; screens arrive in M3). The
  `create-expo-app` template also wrote a `.claude/settings.json` (enables a third-party plugin), an `AGENTS.md` and a
  `LICENSE`; none were asked for, so they were removed. Template advice worth keeping: add Expo packages with
  `npx expo install`, never plain `npm install`, so versions match the SDK.
- `expo-sqlite`'s web build failed to bundle (missing wasm, the "alpha" caveat in the plan), which confirms the choice:
  the web build never imports it. Platform files `loadStatus.web.ts` (local server) and `loadStatus.native.ts` (device)
  keep it out of the web bundle. `ExpoSqliteStorage` is typechecked and bundles for Android, but has no automated test
  (needs a device or emulator), so treat it as unverified until tried on Android.
- Server CORS allows only local origins (`:8081` web dev server, `:8787`), configurable with `FT_WEB_ORIGINS`. Before any
  write endpoint exists (M3) the server needs a per-install token too, since any web page can send simple requests to localhost.
- Upgraded to TypeScript 6 (what Expo SDK 58 expects) and Vitest 5, which cleared the two critical `tinypool` advisories.
  Three moderate `minimatch` advisories remain, inside Expo's CLI tooling (dev only).
- One command to run locally: `npm run dev` (server on 127.0.0.1:8787 + Expo web on :8081). Checked in a headless browser
  against a scratch database: page shows "Schema v7 via local server".

## 2026-12-10: M2 foundation (repository layer)
- `packages/core/src/repo` ports db.py's data functions as plain async functions over `Storage`, returning typed rows
  (no DataFrames). Row types keep the database's snake_case column names so they map one-to-one to the tables and to
  the Python agent tools. Dates are ISO strings everywhere.
- Config tunables live in `CoreConfig` / `DEFAULT_CONFIG` (values from config.py, e.g. duplicate window 5 days and
  similarity 0.6, which differ from the README's older numbers). Core has no environment access; the server builds the
  config from env vars and passes it in.
- `cleanDescription`, `savingsRule`, `looksLikeTransfer` and `round2` are shared pure helpers in core, because import,
  categorizer and reports all need them.
- M2 tracks run in separate git worktrees and branches (`m2/import`, `m2/categorize`, `m2/reports`) and are merged
  into main one at a time after typecheck and tests pass. `retrieval.py` (example lookup for the LLM prompt) moves
  from M4 into M2's categorize track, because the pipeline needs it.

## 2026-12-10: M2 core logic (import, categorize, reports, LM Studio client)
All of it lives in `packages/core` with no platform imports; the server only builds `CoreConfig` from `FT_*` env vars.
- **Parity tests generated from the Python code** (synthetic inputs, committed as fixtures): difflib `SequenceMatcher`
  and `_sim` on 1,849 string pairs, pandas date parsing, `_parse_money`, and scikit-learn's TF-IDF vectors and class
  probabilities. Also checked, not committed (private data): 5,190 real description pairs, 0 mismatches.
- **Deliberate differences from Python**: bare years ("2026") and day/month with no year ("10/05") are rejected as
  dates, where pandas turns them into Jan 1 and year 1; "inf" is not a valid amount; two-digit years follow the
  dateutil rule relative to the current year (so `10/05/69` is 2069 in 2026), matching pandas.
- **Categorizer replaces scikit-learn** with TF-IDF (word 1-2 + char_wb 3-5) and a multinomial logistic regression
  trained with L-BFGS, in TypeScript (`categorize/`). On the owner's real data (3,991 labeled rows, 25 categories, 80/20
  split): accuracy 71.1% vs scikit-learn's 71.2%, 99.7% top-1 agreement, mean confidence difference 0.002, 32.8% vs
  32.5% of rows auto-accepted at the 0.90 threshold (95.8% vs 96.2% of those right). Fit 4s vs 8s.
- The trained model is stored as JSON in the `settings` table (key `ml_classifier`), not a new table, so the schema
  stays v7 and a Python database can still be imported. It is about 5 MB on the owner's data. If that hurts on the
  phone, prune rare n-grams (min_df=2) or store weights in a compact binary form.
- `retrieval.py` was ported here (not M4) because the cascade needs it for LLM context.
- The cascade still never auto-accepts the LLM (`llmThreshold` 1.01): its answer only pre-fills the review queue.
- Review-queue rows keep their pre-filled category, so they count in reports until corrected (same as Python).
- `Categorizer` is the engine interface (`predict(descriptions) -> [category, confidence][]`), ready for M5a.
- LM Studio client uses injected `fetch`, so it runs on Node, browsers and React Native, and is tested against a
  scripted server (model listing and fallbacks, JSON extraction, off-list rejection, concurrency capped at N workers).
- Core's typings contain no DOM or Node; `platform.d.ts` declares only `fetch`, `AbortController` and timers.
- Reports take an explicit `today` for "current year" logic so they are testable; amounts are rounded to cents on
  the decimal value, half away from zero.
- Still to do in M3: wire these into server endpoints and screens (there are no HTTP endpoints beyond `/api/health`).

## 2026-12-10: M3 data layer and parity with the Python reports
- `FinanceService` (core) is the single API the screens use, JSON-safe in and out. Web calls it through the server's
  `POST /api/rpc`; Android runs the same service in-process over Expo SQLite. Screens never touch SQL.
- RPC safety instead of a token: Host must be loopback (stops DNS rebinding), a request carrying an Origin must be on
  the allow-list (stops other web pages), and POST needs `application/json` (browsers only send that cross-site after a
  CORS preflight, which foreign origins fail). Only the service's own methods are callable. 25 MB body cap.
  This replaces the earlier "needs a per-install token" note.
- A database backup (`<name>.pre-import-<timestamp>.db`, newest 5 kept) is written before each bulk import, like the
  Python app's `pre-transaction-import` copies.
- **Numbers match the Python app to the cent.** Method: run `reports.py` on a copy of the real `finance.db` for all 60
  months and 5 years, import the same file into the TypeScript schema, compare through `FinanceService`:
  summaries, Table 1, paycheck totals, roommate balances, running balances and Sankey flows. First run: 359 of 8,050
  numbers were one cent off. Cause: Python rounds with numpy (`rint(x*100)/100`, ties to even) in DataFrames and with
  exact-binary rounding in built-in `round()`, and sums with numpy pairwise summation (`Series.sum()`) and Kahan-style
  group sums (`groupby().sum()`). Added `roundNumpy2`, `roundPy2`, `sumPairwise`, `sumKahan` and used each where
  Python does. Result: 8,050 checks, 0 differences. Fixtures from Python prove the rounding (592 values) and the
  pairwise sum bit for bit; the group sum is only tolerance-tested on contrived inputs because pandas 3.1's exact
  association differs by an ulp there (it still matched on every real month and year).
- To re-run the real-data comparison after changes: generate Python numbers with `reports.py`, import the same database,
  compare via the service (scripts were kept out of the repo because they read personal data).

## 2026-12-10: M3 screens
- Screens: Dashboard (month/year, summary, Table 1, paychecks, charts, trend, Sankey), Transactions (filters, paging,
  bulk edit, manual entry incl. negative amounts), Import (mapping, bank guess, transfers, exact and fuzzy duplicates,
  per-row Import/Skip/Shared, date fixes, then categorize), Review (+ retrain), Budget, Paychecks, Shared (month and
  year, settle, copyable message), Settings (LM Studio model and parallelism, categories, banks, retrain). The
  Assistant page waits for M4.
- Navigation is a small custom shell (sidebar on wide screens, scrolling tabs on phones, `#hash` on web) instead of
  expo-router: eight flat screens need no routing, and it avoids a dependency that is hard to verify here. Swap later if
  deep links are wanted.
- Charts are hand-written SVG (`react-native-svg`): grouped bars, lines, donut and a Sankey. No chart library, so they
  run the same on web and Android. SVG text sets a system font explicitly (browsers default to serif).
- File picking uses `expo-document-picker` on both web and native and reads the file with `fetch(uri)`.
- Production-style local run: `npm start` builds the web app and serves it from the server at http://127.0.0.1:8787
  (same origin, so no CORS). `npm run dev` runs Expo's dev server on :8081 plus the server on :8787.
- Bug found by the browser test: a non-default `FT_SERVER_PORT` broke the app's own requests, because the Origin
  allow-list only knew port 8787. Same-origin requests (Origin equals the loopback Host) are now accepted.
- `tests/e2e_web.py` drives every screen in headless Chromium against a throwaway database, including a CSV upload with
  a transfer and an exact duplicate. It needs `npm run build:web` and Playwright (already in the Python venv), so it is
  run by hand, not in CI.
- NOT verified: the Android build (`ExpoSqliteStorage`, the in-process service, the native file picker). It bundles and
  typechecks, but nothing has run it on a device or emulator. iOS: not started, per the plan.
- NOT in M3 by design: the LM Studio address for a phone (needs a setting for a Tailscale/LAN URL), and light polish
  such as sorting by clicking column headers.

## 2026-12-10: M4 assistant (agent, tools, grounding)
- Ported `agent.py` and `agent_tools.py` into `packages/core/src/assistant`: all 18 tools, staged actions that only
  change data after the user approves, the grounding check (every number and date in an answer must appear in this
  conversation's tool results, with up to two corrective retries, then a visible warning), text-form tool calls,
  `<think>` stripping, history compaction and the step limit. `retrieval.py` was already ported in M2.
- The conversation and pending actions live in `FinanceService` (one conversation per app, like a Streamlit session),
  so approvals run on the same database. New service methods: `assistantState/Ask/Approve/Reject/Reset`. Questions are
  queued so the log stays in order; only open actions can be approved.
- UI is an Assistant page (chat, "Show data used", warnings, Approve/Reject cards with a preview) rather than the
  Python floating bubble, for consistency with the other pages and phone layouts.
- **Verified against Python on real data**: 291 `run_tool` calls (aggregate for every metric x field x grouping, trend,
  query_transactions with all sorts and filters, budget_vs_actual by month and year, budgets, paychecks, shared, review
  queue, overview) on a copy of the real database. 277 identical, the rest differ only in the order of groups with equal
  values. Pandas' default `sort_values` is an unstable quicksort, so Python's order among ties is arbitrary (and which
  tied group survives a `top_n` cut-off); TypeScript breaks ties by group name. Found and fixed one real bug on the way:
  totals in `query_transactions` are summed over the sorted rows, as pandas does, because float addition order matters.
- Deliberate differences: update previews show dates as plain `yyyy-mm-dd` (Python printed a timestamp);
  `roundPy(x, d)` generalizes Python's `round()` for the tools' 4-decimal JSON rounding.
- The browser e2e now includes a scripted fake LM Studio and runs the whole assistant flow (ask, tool call, grounded
  answer, proposal, approve, data changed). Not verified: a real model driving the agent (small local models differ in
  how well they follow the tool format; the app handles text-form calls and empty replies, as Python did).
- Python files are still in the repo. The parity check is approved, so they can go; the `python-v1` tag keeps them
  recoverable. Not done yet because retiring them also means dropping the CI Python job and the README's Python
  instructions, which the owner should confirm.

## 2026-12-10: Python retired; M5a categorizer engines
- The owner approved the parity check, so the Python app, its tests, `requirements.txt`, `run.sh` and the Python CI job
  were removed (commit "Retire the Python app"). It stays recoverable at the `python-v1` tag. Kept: the fixtures that were
  generated from the Python code, and `tests/e2e_web.py` (needs only Playwright, `tests/requirements.txt`).
- Engines implement `Categorizer` and are chosen in Settings: `logreg` (default, identical to the Python app),
  `merchant+logreg` (exact merchant memory first) and `decision+logreg` (external decision model first). `ChainCategorizer`
  lets the first engine reaching the threshold settle a row and otherwise keeps the most confident guess for review.
- Merchant memory confidence is share * n/(n+0.5): one past label gives 0.67 (never auto-accepts at 0.90), five consistent
  labels 0.91, ten 0.95.
- On the owner's real history (3,991 labeled rows, hold out every fifth): at threshold 0.90 merchant+logreg 73.0% vs
  71.8% top-guess accuracy and 34.8% vs 34.3% auto-accepted (96.4% right in both); at 0.80 it auto-accepts 53.1% vs 48.1%
  with 92.7% vs 91.1% right. It helps at every threshold tried, so it is a good option; the default stays `logreg` until
  the owner switches it.
- The decision model is a generic HTTP adapter (POST `{text, labels}` -> `{probabilities}` or `{results:[{label,probability}]}`)
  because no specific service API was available to build against. It is OFF unless the owner enables it AND picks the
  engine; it sends transaction descriptions to the configured URL, so Settings warns about that, and "Test on my history"
  only calls it when asked (at most 200 held-out rows). NOT verified against any real decision-model service.
  An API key field is deferred to M5e (secure storage), so only keyless/local endpoints work for now.

## 2026-12-10: M5e secure storage and app lock
- `SecretStore` (core) keeps API keys and tokens out of the database, backups and logs. Adapters: `Vault` on the server
  (AES-256-GCM file, mode 0600), `SecureStoreSecrets` on Android (Keystore via expo-secure-store), an in-memory one for
  tests. The UI can set or clear only the names in `SECRET_NAMES` and never reads a value back (it sees "set / not set").
  First use: the decision-model API key, sent as a bearer token. Plaid keys (M5d) will use the same store.
- Web app lock is enforced by the server, not the page. With a passphrase set, `/api/rpc` returns 401 without a live
  session token (header `x-session`, kept in sessionStorage); sessions end after 15 idle minutes (`FT_LOCK_IDLE_MINUTES`)
  or on "Lock now"; the passphrase is stored as a scrypt hash; 5 wrong attempts slow down further tries (up to a minute).
  Changing or removing the lock needs a live session AND the current passphrase.
- The same passphrase derives the key that encrypts the vault (scrypt), so while locked (and after a server restart) the
  saved keys are unreadable at rest. Without a passphrase the vault key is a random file beside the database, which only
  keeps secrets out of app.db and its backups; it does not protect against someone who can read the whole data folder.
  A forgotten passphrase cannot be recovered: delete `lock.json` and `secrets.enc` in the data folder (keys are lost).
- Android lock: expo-local-authentication (fingerprint/face/device passcode) before the app loads, and again after 30 s
  in the background. Enabling it first requires a successful authentication so it can't lock you out. NOT verified on a
  device: the native lock and `SecureStoreSecrets` bundle and typecheck only.
- Not covered: encryption of `app.db` itself (SQLite is a plain file; use full-disk encryption), and logging is limited
  to the server's start line, with no transaction data written anywhere.

## 2026-12-10: M5b analyst toolkit
- `packages/core/src/analyst`: 19 deterministic analyses (savings rate, cash-flow forecast, recurring charges,
  subscription audit, anomaly finder, emergency fund, runway, debt payoff (avalanche vs snowball), utilization, match gap,
  contribution room, retirement projection, net worth, allocation drift, fee drag, goal planner, sinking funds, paycheck
  analyzer, planning waterfall). Each returns `inputs`, `assumptions` and `missing_inputs` with its numbers and a
  not-advice note; they are also registered as assistant tools (now 38, with `get_planning_inputs`) and the system prompt
  tells the assistant to quote assumptions, relay missing inputs, and not tell the owner what to do with their money.
- What only the owner knows (age, accounts, debts, match formula, goals, funds, essential categories, order of steps) is one
  JSON document in `settings` (`analyst_profile`), validated on save. Schema stays v7. Edited on the new Planning page.
- "Essential vs discretionary" is a list in that profile (not a column on categories), for the same reason.
- 2026 limits are a data file, `analyst/limits.ts`, with sources and an as-of date; tools flag them stale once the year
  changes. The numbers come from the owner's plan (checked 2026-11-25) and were NOT re-verified for this milestone.
- The planning order is editable (reorder on the Planning page). Default follows the plan: essentials, starter fund,
  401(k) match, high-interest debt (8% APR setting), full fund (3/6/9 months), Roth/HSA, more 401(k), taxable. Surplus is
  take-home minus the month's whole budget; steps with a monthly cost take only that cost, others what they still need.
- Deliberately NOT done: estimating tax liability or checking federal withholding (no verified 2026 brackets available),
  fund recommendations, and anything that needs the product catalog (rate comparison, card rewards, idle-cash cost):
  those come with M5c.
- Checked on the owner's real data (scratch copy): every tool runs in milliseconds with no NaN/Infinity. That check found
  that the subscription audit counted rent and investing transfers as subscriptions ($3,380 a month), so it now excludes
  savings categories, essential-flagged categories and anything over $300 a month, and lists what it excluded.
- Formulas are tested against hand-computed values (amortization, future value, limits with catch-ups and the Roth
  phase-out, fee drag, utilization pay-down). The detectors (recurring, anomalies) use simple, documented heuristics, so
  expect false positives and misses; their assumptions are in every result.

## 2026-12-10: M5c product catalog
- `packages/core/src/catalog/catalog.json` holds dated facts (rates, fees, limits) with a source link per entry, never
  rankings. Everything that quotes a product must come from it: the assistant has four new tools (`catalog_overview`,
  `rate_compare`, `idle_cash_cost`, `card_rewards_optimizer`) and a prompt rule to cite as-of date and source, flag stale
  entries and never recommend a product that isn't in the catalog. Entries older than 30 days are flagged everywhere.
- Seeded ONLY from the owner's plan (checked 2026-11-25): three savings *reference* rates (Fortune 4.70%, Bankrate 4.35%
  with a $5,000 minimum, NerdWallet's 5% promotional listing), the I bond rates and limit, and two cards. The savings rows
  are labelled reference rates, not accounts, because the plan names no institution and none was invented. The Sapphire
  Preferred is marked `incomplete` (the plan has "1x to 5x points" with no category multipliers), so the optimizer skips
  it and says why. None of these figures was re-verified today; the dates say when they were last checked, and I had no way
  to fetch live data.
- `rate_compare` and `idle_cash_cost` do arithmetic on the owner's own accounts against catalog rates (extra interest per
  year after fees, minimums, promotions and their conditions). `card_rewards_optimizer` runs 12 months of spending
  (full amounts, savings categories excluded) through each complete card, net of annual fee, plus the best-card-per-category
  combination with all fees counted. Caps, rotating categories, interest and credit effects are not modelled (stated in
  the output). Tools report arithmetic ordered by value, and say they do not rank or recommend.
- Weekly refresh: `catalog/REFRESH.md` is the procedure (check each source, update `asOf` only after checking, cite pages,
  no invented figures, review as a pull request). `.github/workflows/catalog-freshness.yml` runs every Monday and opens (or
  comments on) a `catalog-stale` issue when an entry is over 30 days old; it does not fetch rates itself. Fetching needs an
  agent with web access, and a scheduled cloud agent is something the owner has to set up (it was not created here).
- `npm run catalog:check -w @ft/server [-- --fresh]` validates the file (shape, dates, links, ids); the shape check runs
  in the test suite, the freshness check only in the weekly workflow so the build doesn't go red when data ages.

## 2026-12-10: M5d optional Plaid
- Plaid is a Settings toggle, OFF by default. Off means no Plaid code runs and no request is sent: every Plaid service method
  checks the toggle first, the browser never loads Plaid's script until you click Connect, and the browser e2e fails if
  any request to plaid.com is made during a run that never connected a bank.
- The local server is the backend (the plan's "tiny backend"). Client id, secret and each bank's access token live in the
  encrypted vault from M5e (`plaid_client_id`, `plaid_secret`, `plaid_token_<item>`); the database holds only non-secret
  connection info (institution, accounts, cursor) in `settings`, and status never returns tokens or cursors. Because the
  secret must never be on a phone, Plaid is available only through the server: `createService({ plaid: true })` is set by the
  server and not by the Android build, which refuses with an explanation.
- `PlaidClient` (core, injected fetch) covers `/link/token/create`, `/item/public_token/exchange`, `/accounts/get`,
  `/transactions/sync` (pages of 500, `include_original_description`) and `/item/remove`. Errors become readable messages
  that never include the secret.
- Sync is idempotent. Schema is now v8: `transactions.external_id` (Plaid's transaction id) with a partial unique index.
  Only posted USD rows are imported (pending ones arrive when posted; non-USD are counted and skipped). Rows go through the
  normal categorize-and-review pipeline. An exact match of a CSV-imported row is skipped as the same transaction; a similar
  but not identical one is imported and flagged for review rather than dropped. Modified rows update date, amount and text only,
  never category or sharing. Removed rows are deleted. The cursor is saved last and every step is safe to repeat, so a failure
  part-way is finished by the next sync; "mutation during pagination" restarts the sync (up to 3 tries).
- Each Plaid account is mapped to one of the app's banks (guessed from the institution name with the same hints the CSV
  importer uses, editable per account); until chosen its rows have no bank.
- Disconnect calls `/item/remove` (which ends Plaid's per-Item billing), then deletes the token; if Plaid is unreachable the
  token is kept so it can be retried. Imported transactions stay.
- NOT verified against real Plaid: there were no keys and no way to reach Plaid from here, so the client is written from
  Plaid's documented API and tested only against a scripted fake (request shapes, pagination, errors, lifecycle). Not covered:
  OAuth banks, which need a redirect URI registered with Plaid and served over HTTPS in production (the local
  http://127.0.0.1 page probably can't do that without extra setup); Link on Android (needs a native SDK and a
  development build); Plaid Link's own UI. Billing: Plaid charges per connected Item per month once a token exists, and
  production access is a separate application; the Settings card says so.
- Because the schema moved to v8, the TypeScript database can no longer be opened by the retired Python app (irrelevant now).
  The legacy importer upgrades its copy of an old file to v8 before importing.

## 2026-12-10: live assistant test against a real model
- `npm run live:assistant -w @ft/server [-- --model <id>]` runs the real agent against LM Studio on a seeded throwaway
  database (clock set after the catalog dates) and checks answers against figures computed independently, plus tool use,
  grounding warnings and that a write request is staged but never applied. 13 cases: totals, budgets, shared expenses, my
  share vs full amount, review queue, a question with no data, an off-topic question, overspending, missing planning inputs,
  catalog dates and sources, an unlisted product, and a staged write.
- Model tried: `nvidia/nemotron-3-nano-4b` (4B, loaded). First run 9/9 on the original cases; with the M5 probes added 11/13,
  then 13/13 on three consecutive runs after the fixes below. One model, small sample, temperature 0 (still not fully
  deterministic): treat as a smoke test, not a guarantee, and rerun after changing prompts or tools.
- Findings and fixes: (1) a real hole in the grounding check: dates and negative numbers typed with typographic hyphens
  (U+2011, en/em dash, U+2212) were never checked; they are now normalized before checking (tests added). (2) "in total" was
  answered for the current month only (grounded, but the wrong question); the prompt now says not to narrow the time range
  unless asked. (3) Two failures were my own wrong expectations (Gas, not Rent, was the only overage) and a regex that
  missed a Unicode hyphen. Remaining weakness the check can't catch: a date that exists in the evidence but is attached to the
  wrong thing (an earlier run called the catalog "as of" the harness's fake today instead of 2026-11-25).

## 2026-12-10: tool-coverage audit and generic real-data live tests
- `npm run live:assistant -w @ft/server -- --db <copy of your database>` now runs 19 generic questions against real data. Each
  expected figure is computed by calling the tools directly, so the test is whether the model picks the right tool and
  arguments and reports the result faithfully. Options: `--only <text>`, env `FULL=1` (full answers), `CALLS=1` (tool calls).
  Use a COPY: staged writes are never applied, but the harness opens the file read-write.
- The audit was empirical: the first real-data run (14 cases) scored 6/14, then 11/14 once a harness bug (thousands commas)
  was fixed. The real failures showed tool and prompt gaps, not just model weakness:
  1. no way to resolve "last month / last quarter / last 30 days" (the model took the partial current month as "last month");
  2. the full-amount option was called `amount`, and the 4B model chose it for any "how much" question (off by thousands);
  3. `budget_vs_actual` without `year` returned only the current month for a "this year" question;
  4. long assumptions text came before the headline numbers, and the model quoted a line item instead of the total.
- Added tools (48 total): `resolve_period`, `compare_periods`, `income_summary`, `list_imports` (read) and `add_transaction`,
  `set_planning_inputs` (staged writes); `update_transactions` can now set a partial `shared_amount` (the old code treated it
  as a boolean, a Python quirk). Prompt: calendar facts computed in code (this/last month, year, last 30 days...), "never last
  month = the current month", default to `my_share`, don't narrow time ranges, pass `year`/dates for yearly questions.
  Tool output now leads with the answer (and `missing_inputs` first when present), assumptions last. The advertised field
  values are `my_share` and `full_amount_before_split` (`amount` is still accepted). Subscription window defaults to 12 months.
- Result with `nvidia/nemotron-3-nano-4b`: real data 19/19 on two consecutive runs; seeded suite 13/13. Still one small model
  and a few runs: run it again after any prompt or tool change, and with a larger model if you switch.
- Known remaining gaps (deliberate): the assistant cannot import CSV files, change accounts/debts/goals (Planning page), edit
  the catalog, or approve its own proposals; a time-of-day or weekday breakdown of spending does not exist.

## 2026-12-10: iOS branch started (`release/ios`)
- Owner said go. Recommendation taken (the plan left it to the owner at the gate): reuse the Expo app and add the Apple pieces,
  rather than rewriting in SwiftUI, because everything built so far (core logic, screens, tests) carries over. Reversible: it is all
  on `release/ios` and nothing here is on `main`.
- Environment limit: this machine is Linux with no Apple tooling, account or device. So what is *verified here* is the iOS JS bundle,
  the generated native project and its Info.plist, and the unit and web tests; what is NOT verified is compiling, signing, running on a
  device, Face ID, the Keychain behaviour, layouts on a real iPhone/iPad, and TestFlight. `docs/ios.md` lists exactly what needs the owner.
- Added: an LM Studio address setting (a phone can't use `localhost`; also benefits Android; applied without a restart and
  validated); safe-area handling instead of a hard-coded 36px; Keychain accessibility `WHEN_UNLOCKED_THIS_DEVICE_ONLY` for secrets and the
  lock flag; app name, slug and `scheme`; iOS `infoPlist` (Face ID and local-network usage text, ATS limited to local networking,
  export compliance false); `expo-local-authentication` plugin; `eas.json` profiles; `app.config.js` so the bundle identifier comes from
  `IOS_BUNDLE_ID` (the committed `com.example.financetracker` is a placeholder the owner must replace: it has to be unique to them).
- CI on this branch (`ios.yml`): typecheck, unit tests, iOS Hermes bundle, `expo prebuild` and `scripts/checkIosConfig.mjs` (8 checks on the
  generated plist and Xcode project), `expo-doctor`. `ios-build.yml` is a manual EAS build that needs the owner's `EXPO_TOKEN` and
  `IOS_BUNDLE_ID`. Generated `ios/` and `android/` folders are git-ignored (continuous native generation).
- `expo prebuild` rewrites the `android` npm script as a side effect; that was reverted. It only happens in the CI workspace.
- Tailscale and ATS: iOS treats `100.x` and `*.ts.net` as non-local, so plain http to them is blocked; the guide recommends Tailscale HTTPS
  instead of loosening ATS globally.
- Not started, by design: Apple's on-device model (needs Xcode, an Apple-Intelligence device and iOS 26 to build and test; the seam is
  `LlmClient`), Plaid on iPhone (the secret must never be on a phone), and sync. Sync is an open decision for the owner with options in `docs/ios.md`.

## 2026-12-10: backup file chosen for moving data between devices (release/ios)
- Owner chose the backup file over live sync. `packages/core/src/backup`: a versioned JSON file (`finance-tracker-backup`), rows by column
  name so it survives schema changes (older files restore with new columns at their defaults, unknown columns are dropped, a newer
  schema or format is refused). Integrity: per-table counts and the transaction total are recorded and re-checked on read and after restore.
- Restore REPLACES all data inside one transaction and reads the result back before committing, so any failure leaves the existing data
  untouched. The server takes its usual pre-import database copy first. The assistant's conversation is cleared (it referred to old data).
- Never in a backup: API keys, Plaid tokens and connections, app lock, the trained model, device-specific and opt-in settings (the
  allow-list is `BACKUP_SETTINGS`). Restoring cannot turn Plaid or the decision model on. Tested by planting secrets and checking the file.
- Shared by every platform: web downloads a file, phones save it through the share sheet (`expo-file-system` + `expo-sharing`) and read
  one with the document picker. The native save path bundles for iOS and Android but is NOT verified on a device.
- Verified: 205 core tests (round trip, secrets excluded, tampering, atomic rollback, v7-era files, 2,500-row chunking); browser e2e
  (export download, delete a transaction, restore, it is back); the real database round-trips with every table identical.
- Bug found by the new e2e and fixed: Settings' `act()` helper overwrote messages that an action set itself, so the retrain result and Plaid
  sync summaries were silently disappearing since M5.

## 2026-12-10: the desktop app now runs the new TypeScript app
- The old "Finance Tracker" menu launcher still pointed at the deleted `run.sh`. Replaced by `scripts/finance-tracker.sh` (start,
  stop, status, restart, logs, install-launcher): finds Node through fnm without a shell profile, rebuilds the web app when the source is
  newer than the last build, starts the server in its own process group (so Stop ends exactly what it started), keeps a pid file, opens the
  browser, and still starts LM Studio's server if it isn't running. `FT_NO_BROWSER=1` skips opening a window (used for testing).
- The owner's data was imported once into `data/app.db` (4,016 transactions, 1,320 budget rows, 2,768 paycheck lines; `finance.db` untouched,
  checksum verified before and after). The old scikit-learn model can't be loaded, so the categorizer was retrained: 3,991 labeled rows,
  25 categories, 70.9% cross-validated; `npm run retrain -w @ft/server` does this again (needed after restoring a backup).
- The checkout was moved to `main`; `release/ios` stays pushed and untouched, and is where the backup file and LM Studio address setting live
  until the owner asks for them on main.
- Known display detail: the dashboard's month total is the sum of the rounded category rows (as in the Python app), so it can differ by a cent
  from the assistant's unrounded total.

## 2026-12-10: backup file and LM Studio address merged to main
- At the owner's request these two features were brought from `release/ios` to `main` as separate commits, taking only their own files:
  the saved LM Studio address (`llm_base_url` setting, applied without a restart) and the backup file (`packages/core/src/backup`, the
  Backup card in Settings, web download or phone share sheet). Both work on every platform, including the desktop app.
- Deliberately left on `release/ios` (rule 7): iOS native config, Keychain accessibility options, safe-area handling, the iOS workflows,
  EAS profiles and `docs/ios.md`. The only app.json change taken is the `expo-sharing` plugin the backup export needs.
- Verified on main: 205 core + 32 server tests, the browser e2e (export, delete a transaction, restore, it is back, then the app-lock flow),
  and JS bundles for web, Android and iOS. The native save path (file write + share sheet) is still unverified on a real device.
- After restoring a backup, retrain the categorizer (`npm run retrain -w @ft/server` or Settings); the model is not part of a backup.
