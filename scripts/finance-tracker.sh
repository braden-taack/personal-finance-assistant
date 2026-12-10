#!/usr/bin/env bash
# Start / stop the Finance Tracker (the replacement for the old run.sh).
#
#   scripts/finance-tracker.sh                  start in the background (or just open it if already running) and open the browser
#   scripts/finance-tracker.sh stop|status|restart|logs
#   scripts/finance-tracker.sh install-launcher  add "Finance Tracker" (with a Stop action) to the application menu
#
# It serves the built web app and the API from one local server on 127.0.0.1 only. PORT: FT_SERVER_PORT (default 8787).
# Your data is data/app.db. The server is rebuilt into the web app automatically when the source is newer than the last build.
set -euo pipefail

DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
PORT="${FT_SERVER_PORT:-8787}"
URL="http://127.0.0.1:${PORT}"
PIDFILE="$DIR/data/server.pid"
LOG="$DIR/data/server.log"
LMS="$HOME/.lmstudio/bin/lms"
cd "$DIR"
mkdir -p data

# Desktop launchers don't read your shell profile, so find Node ourselves (fnm, as installed for this project).
if ! command -v node >/dev/null 2>&1; then
    export PATH="$HOME/.local/share/fnm:$PATH"
    command -v fnm >/dev/null 2>&1 && eval "$(fnm env)"
fi
command -v node >/dev/null 2>&1 || { echo "Node isn't installed (this project uses Node 22 through fnm)."; exit 1; }

say() {   # print, and show a desktop notification when there's no terminal (launched from the menu)
    echo "$1"
    if [ ! -t 1 ] && command -v notify-send >/dev/null; then notify-send "Finance Tracker" "$1" 2>/dev/null || true; fi
}

healthy() { curl -fs -o /dev/null --max-time 2 "$URL/api/health"; }
running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }
open_browser() { [ -n "${FT_NO_BROWSER:-}" ] || xdg-open "$URL" >/dev/null 2>&1 & }   # FT_NO_BROWSER=1 skips opening a window

needs_build() {
    [ ! -f apps/mobile/dist/index.html ] && return 0
    [ -n "$(find apps/mobile/src apps/mobile/App.tsx apps/mobile/app.json packages/core/src -type f -newer apps/mobile/dist/index.html -print -quit)" ]
}

ensure_llm() {   # optional: the app works without it (uncertain rows just go to the review queue)
    if ! curl -fs -o /dev/null --max-time 2 http://127.0.0.1:1234/v1/models && [ -x "$LMS" ]; then
        echo "Starting the LM Studio server…"
        "$LMS" server start >/dev/null 2>&1 || echo "Couldn't start LM Studio; continuing without it."
    fi
}

start() {
    if healthy; then
        open_browser
        echo "Already running at $URL"
        return
    fi
    if [ ! -e data/app.db ] && [ -e data/finance.db ]; then
        echo "Note: data/app.db doesn't exist yet, so the app will start empty. To bring your old data over once: npm run import-legacy -w @ft/server -- data/finance.db"
    fi
    if needs_build; then
        say "Building the web app (a minute)…"
        CI=1 npm run -s build:web >>"$LOG" 2>&1 || { say "The build failed. See data/server.log."; exit 1; }
    fi
    ensure_llm
    # own process group, so stop can end the server and everything it started
    setsid nohup npm run -s server >>"$LOG" 2>&1 &
    echo $! >"$PIDFILE"
    for _ in $(seq 1 60); do
        if healthy; then
            open_browser
            echo "Running at $URL (logs: data/server.log; stop with scripts/finance-tracker.sh stop)"
            return
        fi
        sleep 1
    done
    say "The server didn't start within a minute. See data/server.log."
    exit 1
}

stop() {
    if ! running; then
        rm -f "$PIDFILE"
        echo "Not running."
        return
    fi
    local pid; pid="$(cat "$PIDFILE")"
    kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true   # only the group this script started
    for _ in $(seq 1 10); do running || break; sleep 1; done
    rm -f "$PIDFILE"
    say "Finance Tracker stopped."
}

install_launcher() {
    local dest="$HOME/.local/share/applications/finance-tracker.desktop"
    mkdir -p "$(dirname "$dest")"
    cat >"$dest" <<EOD
[Desktop Entry]
Type=Application
Name=Finance Tracker
Comment=Personal finance dashboard (runs locally)
Exec="$DIR/scripts/finance-tracker.sh"
Icon=accessories-calculator
Terminal=false
Categories=Office;Finance;
Actions=stop;

[Desktop Action stop]
Name=Stop Finance Tracker
Exec="$DIR/scripts/finance-tracker.sh" stop
EOD
    command -v update-desktop-database >/dev/null && update-desktop-database "$(dirname "$dest")" >/dev/null 2>&1 || true
    echo "Installed $dest — look for \"Finance Tracker\" in the application menu."
}

case "${1:-start}" in
    start) start ;;
    stop) stop ;;
    restart) stop; start ;;
    status)
        if healthy; then echo "Running at $URL (pid $(cat "$PIDFILE" 2>/dev/null || echo '?'))"; else echo "Not running."; fi ;;
    logs) tail -n 50 -f "$LOG" ;;
    install-launcher) install_launcher ;;
    *) echo "Usage: scripts/finance-tracker.sh [start|stop|restart|status|logs|install-launcher]"; exit 2 ;;
esac
