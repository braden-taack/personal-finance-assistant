"""End-to-end check of the React Native web app against a throwaway database.

    npm run build:web                  # once, and after UI changes
    .venv/bin/python tests/e2e_web.py  # needs playwright (pip) and its chromium: python -m playwright install chromium

Starts the local server on a temp database and a spare port, then drives every screen in a headless browser:
dashboard numbers, adding / filtering / deleting transactions, a CSV import with duplicates and a transfer,
review, budget, paychecks, shared expenses and settings. Fails on any page error or console error.
"""
import json, os, re, signal, subprocess, sys, tempfile, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright, expect



class FakeLMStudio(BaseHTTPRequestHandler):
    """A scripted LM Studio: lists one loaded model; answers the assistant's questions via tool calls, then text."""

    def log_message(self, *a):
        pass

    def _send(self, body):
        data = json.dumps(body).encode()
        self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(data))); self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._send({"data": [{"id": "fake/model", "state": "loaded", "type": "llm"}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        msgs = body["messages"]
        last = msgs[-1]
        question = next((m["content"] for m in reversed(msgs) if m["role"] == "user" and not m["content"].startswith("[app notice]")), "")
        call = lambda name, args: {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
        if "[categorize" in json.dumps(msgs[0]).lower() or "categorize one person" in msgs[0]["content"]:
            reply = {"role": "assistant", "content": '{"category": "Groceries", "confidence": 0.5}'}   # the import's LLM fallback
        elif last["role"] == "tool":
            data = json.loads(last["content"])
            reply = {"role": "assistant", "content": f"You spent ${data['overall']['value']:.2f} in total." if "overall" in data else "I proposed that change."}
        elif "spend" in question:
            reply = call("aggregate", {"metric": "sum"})
        else:
            reply = call("update_transactions", {"where": {"search": "whole foods"}, "changes": {"category": "Restaurants"}})
        self._send({"choices": [{"message": reply}]})


lm = HTTPServer(("127.0.0.1", 0), FakeLMStudio)
threading.Thread(target=lm.serve_forever, daemon=True).start()

ROOT = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get("E2E_PORT", "8791"))
BASE = f"http://127.0.0.1:{PORT}"
tmp = Path(tempfile.mkdtemp())
env = {**os.environ, "FT_DB_PATH": str(tmp / "e2e.db"), "FT_SERVER_PORT": str(PORT), "NODE_NO_WARNINGS": "1",
       "FT_LLM_URL": f"http://127.0.0.1:{lm.server_port}/v1", "INIT_CWD": str(ROOT)}
if not (ROOT / "apps/mobile/dist/index.html").exists():
    sys.exit("Build the web app first: npm run build:web")
server = subprocess.Popen(["npm", "run", "-s", "server"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
try:
    for _ in range(60):
        try:
            urllib.request.urlopen(f"{BASE}/api/health", timeout=1); break
        except Exception:
            time.sleep(0.5)
    else:
        sys.exit("server did not start")

    csv = tmp / "capital_one_2026-10.csv"
    csv.write_text("\n".join([
        "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit",
        "2026-10-01,2026-10-02,1234,WHOLE FOODS #999,Merchandise,54.10,",
        "2026-10-02,2026-10-03,1234,CAPITAL ONE AUTOPAY PYMT,Payment/Credit,,500.00",
        "2026-10-03,2026-10-04,1234,ZZZ UNKNOWN VENDOR,Other,33.00,",
        "2026-10-04,2026-10-05,1234,WHOLE FOODS REFUND,Merchandise,,10.00",
    ]) + "\n")

    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        plaid_requests = []
        page.on("request", lambda r: plaid_requests.append(r.url) if "plaid.com" in r.url else None)
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page.on("console", lambda m: errors.append(f"console: {m.text}") if m.type == "error" else None)
        go = lambda name: (page.get_by_role("tab", name=name).click(), page.wait_for_timeout(400))
        page.goto(BASE, wait_until="networkidle")

        # Dashboard: seeded budget and paychecks
        expect(page.get_by_text("Summary by category")).to_be_visible()
        expect(page.get_by_text("$4,670.42").first).to_be_visible()          # take-home of both paychecks
        expect(page.get_by_text("$5,299.13").first).to_be_visible()          # budget total
        print("dashboard: OK")

        # Transactions: add, filter, delete
        go("Transactions")
        page.get_by_role("button", name="Add transaction").click()
        page.get_by_text("Add a transaction").wait_for()
        ins = page.get_by_text("Add a transaction").locator("xpath=ancestor::div[1]/..").locator("input")   # the form's Date, Description, Amount
        ins.nth(0).fill("2026-10-07"); ins.nth(1).fill("Coffee shop"); ins.nth(2).fill("4.50")
        page.get_by_role("button", name="Add", exact=True).click()
        expect(page.get_by_text("Added.")).to_be_visible()
        expect(page.get_by_text("Coffee shop")).to_be_visible()
        page.get_by_placeholder("e.g. whole foods").fill("nomatch")
        expect(page.get_by_text("No transactions match.")).to_be_visible()
        page.get_by_placeholder("e.g. whole foods").fill("coffee")
        expect(page.get_by_text("Coffee shop")).to_be_visible()
        page.get_by_text("Coffee shop").click()                              # selects the row
        expect(page.get_by_text("1 selected")).to_be_visible()
        page.get_by_role("button", name="Delete…").click()
        page.get_by_role("button", name=re.compile("Really delete 1")).click()
        expect(page.get_by_text("Deleted 1.")).to_be_visible()
        print("transactions: OK")

        # Import: upload, bank guessed from the filename, flags, decisions, commit
        go("Import")
        with page.expect_file_chooser() as fc:
            page.get_by_role("button", name="Choose CSV file").click()
        fc.value.set_files(str(csv))
        expect(page.get_by_text("Pre-selected from: filename.")).to_be_visible()
        page.get_by_role("button", name="Analyze file").click()
        expect(page.get_by_text("4 rows")).to_be_visible()
        expect(page.get_by_text("payment/transfer", exact=True)).to_be_visible()          # the autopay row is flagged (and skipped by default)
        expect(page.get_by_role("button", name="Categorize & import 3 row(s)")).to_be_enabled()
        page.get_by_role("button", name="Categorize & import 3 row(s)").click()
        expect(page.get_by_text(re.compile(r"Imported 3 rows \(1 skipped\)"))).to_be_visible(timeout=30000)
        print("import: OK")

        # importing the same file again: every non-transfer row is an exact duplicate and defaults to Skip
        with page.expect_file_chooser() as fc:
            page.get_by_role("button", name="Choose a different file").click()
        fc.value.set_files(str(csv))
        page.get_by_role("button", name="Analyze file").click()
        expect(page.get_by_text("exact duplicate").first).to_be_visible()
        expect(page.get_by_role("button", name="Categorize & import 0 row(s)")).to_be_disabled()
        print("duplicates: OK")

        # Assistant: answer from tool data, propose a change, approve it, and see the data change
        go("Assistant")
        expect(page.get_by_text("fake/model · temperature 0")).to_be_visible()
        page.get_by_placeholder("e.g. What did I spend").fill("How much did I spend in total?")
        page.get_by_role("button", name="Send").click()
        expect(page.get_by_text(re.compile(r"You spent \$\d[\d,]*\.\d\d in total"))).to_be_visible(timeout=20000)
        page.get_by_role("button", name=re.compile("Show data used")).click()
        expect(page.get_by_text("aggregate").first).to_be_visible()
        page.get_by_placeholder("e.g. What did I spend").fill("Move whole foods to restaurants")
        page.get_by_role("button", name="Send").click()
        expect(page.get_by_text("Pending: Set category = Restaurants")).to_be_visible(timeout=20000)
        page.get_by_role("button", name="Approve").click()
        expect(page.get_by_text(re.compile("✅ Set category = Restaurants"))).to_be_visible(timeout=20000)
        go("Transactions")
        page.get_by_placeholder("e.g. whole foods").fill("whole foods")
        expect(page.get_by_text("Restaurants").first).to_be_visible()
        print("assistant: OK")

        # Review: the unknown vendor has no confident category
        go("Review")
        expect(page.get_by_text("ZZZ UNKNOWN VENDOR")).to_be_visible()
        print("review: OK")

        # Budget
        go("Budget")
        expect(page.get_by_text("Total monthly budget: $5,299.13")).to_be_visible()
        page.get_by_role("button", name="Save budget for this month").click()
        expect(page.get_by_text(re.compile("Saved budget for"))).to_be_visible()
        print("budget: OK")

        # Paychecks
        go("Paychecks")
        expect(page.get_by_text("Mid Month Paycheck")).to_be_visible()
        expect(page.get_by_text("Take-home $2,335.21").first).to_be_visible()
        page.get_by_role("button", name="Save paychecks for this month").click()
        expect(page.get_by_text(re.compile("Saved paychecks for"))).to_be_visible()
        print("paychecks: OK")

        # Planning: waterfall renders from the seeded paychecks and budget; entering inputs changes what is asked for
        go("Planning")
        expect(page.get_by_text("Where this month's surplus goes")).to_be_visible()
        expect(page.get_by_text("Starter emergency fund", exact=True).first).to_be_visible()
        expect(page.get_by_text("Needed to complete the picture")).to_be_visible()
        expect(page.get_by_text("Rates, bonds and cards (dated catalog)")).to_be_visible()
        expect(page.get_by_text("Wells Fargo Active Cash").first).to_be_visible()
        expect(page.get_by_text("rates not captured")).to_be_visible()               # the incomplete card is shown as such, not guessed
        expect(page.get_by_text("Informational only").first).to_be_visible()
        page.get_by_text("Age", exact=True).locator("xpath=following-sibling::input[1]").fill("35")
        page.get_by_text("Employer adds this % of your contribution", exact=True).locator("xpath=following-sibling::input[1]").fill("50")
        page.get_by_text("…on contributions up to this % of salary", exact=True).locator("xpath=following-sibling::input[1]").fill("6")
        page.get_by_role("button", name="Save inputs").first.click()
        expect(page.get_by_text("Saved. The figures above are updated.")).to_be_visible()
        expect(page.get_by_text("Already contributing enough for the full match.")).to_be_visible()
        print("planning: OK")

        # Shared + Settings
        go("Shared")
        expect(page.get_by_text("Roommate owes this month")).to_be_visible()
        go("Settings")
        expect(page.get_by_text("Reachable at")).to_be_visible()                # the fake LM Studio
        expect(page.get_by_text("Database schema v8")).to_be_visible()
        # Plaid is optional and off: the card is there, turning it on only reveals setup (no keys, no network), and off again
        expect(page.get_by_text("Bank connections with Plaid (optional)")).to_be_visible()
        expect(page.get_by_text("Plaid bills each connected bank")).to_have_count(0)
        page.get_by_role("checkbox", name="Turn on Plaid").click()
        expect(page.get_by_text("Plaid bills each connected bank")).to_be_visible()
        expect(page.get_by_role("button", name="Connect a bank")).to_be_disabled()   # no keys saved
        page.get_by_role("checkbox", name="Turn on Plaid").click()
        expect(page.get_by_text("Plaid is off.")).to_be_visible()
        print("shared + settings: OK")

        # Backup: export a file, delete a transaction, restore from the file, and the transaction is back
        go("Settings")
        with page.expect_download() as dl:
            page.get_by_role("button", name="Export backup").click()
        backup_path = tmp / "backup.json"
        dl.value.save_as(str(backup_path))
        data = json.loads(backup_path.read_text())
        assert data["format"] == "finance-tracker-backup" and data["tables"]["transactions"], "backup file is empty or malformed"
        assert {r["key"] for r in data["tables"]["settings"]} <= {"analyst_profile", "categorizer_engine", "ml_threshold", "llm_model", "llm_parallel"}, "a backup must only carry the allow-listed settings"
        expect(page.get_by_text(re.compile(r"Downloaded finance-tracker-backup-.*\.json"))).to_be_visible()
        go("Transactions")
        page.get_by_placeholder("e.g. whole foods").fill("zzz unknown")
        expect(page.get_by_text("ZZZ UNKNOWN VENDOR")).to_be_visible()
        page.get_by_text("ZZZ UNKNOWN VENDOR").click()
        page.get_by_role("button", name="Delete…").click()
        page.get_by_role("button", name=re.compile("Really delete 1")).click()
        expect(page.get_by_text("Deleted 1.")).to_be_visible()
        go("Settings")
        with page.expect_file_chooser() as fc:
            page.get_by_role("button", name="Restore from a backup…").click()
        fc.value.set_files(str(backup_path))
        expect(page.get_by_text("In the backup")).to_be_visible()
        expect(page.get_by_text("Restoring replaces everything above")).to_be_visible()
        page.get_by_role("button", name="Replace my data with this backup").click()          # asks again before doing it
        page.get_by_role("button", name=re.compile("Yes, replace my")).click()
        expect(page.get_by_text(re.compile(r"Restored \d+ transactions"))).to_be_visible(timeout=20000)
        go("Transactions")
        page.get_by_placeholder("e.g. whole foods").fill("zzz unknown")
        expect(page.get_by_text("ZZZ UNKNOWN VENDOR")).to_be_visible()
        print("backup: OK")

        # App lock: set a passphrase, reload into the lock screen, wrong then right passphrase, lock now, remove
        field = lambda label: page.get_by_text(label, exact=True).locator("xpath=following-sibling::input[1]")
        go("Settings")
        field("Passphrase (8+ characters)").fill("correct horse battery")
        field("Repeat it").fill("correct horse battery")
        page.get_by_role("button", name="Turn on lock").click()
        expect(page.get_by_text("App lock is on")).to_be_visible()
        page.get_by_role("button", name="Lock now").click()
        expect(page.get_by_text("Finance Tracker is locked")).to_be_visible()
        field("Passphrase").fill("not the passphrase")
        page.get_by_role("button", name="Unlock").click()
        expect(page.get_by_text("Wrong passphrase.")).to_be_visible()
        field("Passphrase").fill("correct horse battery")
        page.get_by_role("button", name="Unlock").click()
        expect(page.get_by_text("Database schema v8")).to_be_visible(timeout=15000)   # reopens on the tab it was locked on
        page.reload(wait_until="networkidle")                                     # the session survives a reload in this tab
        expect(page.get_by_text("Database schema v8")).to_be_visible()
        # a second browser context has no session: the server itself refuses it
        other = browser.new_context().new_page()
        other.goto(BASE, wait_until="networkidle")
        expect(other.get_by_text("Finance Tracker is locked")).to_be_visible()
        other.close()
        go("Settings")
        page.get_by_text("Current passphrase", exact=True).wait_for()
        field("Current passphrase").fill("correct horse battery")
        page.get_by_role("button", name="Remove lock").click()
        expect(page.get_by_text("App lock removed.")).to_be_visible()
        print("app lock: OK")

        # phone width: tabs scroll, content still renders
        page.set_viewport_size({"width": 390, "height": 800})
        go("Dashboard")
        expect(page.get_by_text("Summary by category")).to_be_visible()
        browser.close()

    # the lock test deliberately sends a wrong passphrase (400) and loads the app without a session (401)
    if plaid_requests:
        sys.exit("The app contacted Plaid although it was never connected: " + ", ".join(plaid_requests))
    bad = [e for e in errors if "favicon" not in e and not re.search(r"status of (400|401)", e)]
    if bad:
        sys.exit("browser errors:\n" + "\n".join(bad[:10]))
    print("E2E OK")
finally:
    os.killpg(server.pid, signal.SIGTERM)
