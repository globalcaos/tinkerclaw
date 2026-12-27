#!/usr/bin/env python3
"""One line in a chat on the first morning a secret scan did not finish. Standard library only.

FOR: 13 nights (2026-12-09 to 12-21) ended without a complete plumber pass and nobody was told: the only signs were a file and
     the keeper's own page. Runs apart from the plumber, so a plumber that never started is noticed too.
DERIVED: 2026-12-21, the IT area's decision. Fixed words and counts only: nothing from a report's body goes out.
CHANGE: the chat is $KEEPER_ALARM_CHAT, set in the installed unit (no chat key in the repository).

Usage: plumber_alarm.py [--config FILE] [--print]      --print shows the line and sends nothing
Exit 0: all well, or the line was sent. 1: the line could not be sent (the unit then shows as failed).
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import keeperconf  # noqa: E402
from requests_scan import calls_not_read  # noqa: E402

DAY = 86400
WHY = {"time_limit": "it reached its time limit", "no_free_time": "the backup or the main scan left it no free time",
       "other_job_started": "another night job started", "told_to_stop": "it was stopped", "kill_switch": "the stop switch is on",
       "ledger_went_back": "the ledger file was replaced", "running": "it died or is still running"}


def plumber_problem(cfg, now, running):
    path = os.path.join(cfg["state_dir"], "reports", "plumber-report-%s.md" % time.strftime("%Y-%m-%d", time.gmtime(now)))
    if running:
        return "the nightly secret scan is still running"
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return "the nightly secret scan left no report"
    if "Kill switch is on" in text:
        return "the nightly secret scan read nothing: the stop switch is on"
    wrong = []
    if "## NOT COMPLETE" in text:
        wrong.append("the nightly secret scan did not finish")
    if "## CANARY MISSED" in text:
        wrong.append(canary_line(text))
    return "; ".join(wrong) or None


def canary_line(text):
    """One plain line for planted test keys the night did not catch (places and rules only, never a value)."""
    sec = text.split("## CANARY MISSED", 1)[1].split("\n## ", 1)[0]
    n = len([x for x in sec.splitlines() if x.startswith("- ")])
    return "%d planted test key%s (canaries) were NOT caught" % (n, "" if n == 1 else "s")


def not_read_problem(cfg):
    try:
        with open(os.path.join(cfg["state_dir"], "requests-state.json"), encoding="utf-8") as f:
            n = calls_not_read(json.load(f))
    except (OSError, ValueError):
        return None  # requests_problem() says it
    return "%d model calls were NOT read: their text is not where the scan looks (the ledger's layout changed?)" % n if n else None


def requests_problem(cfg, now):
    try:
        with open(os.path.join(cfg["state_dir"], "requests-state.json"), encoding="utf-8") as f:
            st = json.load(f)
    except (OSError, ValueError):
        return "the scan of the compressed requests has never run"
    done = st.get("new_done") or 0
    if done < (st.get("started") or 0) or now - done > DAY + 6 * 3600:
        return "the scan of the compressed requests did not finish the new ones (%s)" % WHY.get(st.get("result"), "it did not run")
    if st.get("lo", 0) > 0 and now - (st.get("backlog_moved") or st.get("new_done") or 0) > 3 * DAY:
        return "the backlog of old compressed requests has not moved for 3 days"
    return None


FULL_TIMER_LINK = os.path.expanduser("~/.config/systemd/user/timers.target.wants/keeper-fullsearch.timer")


def full_problem(cfg, now):
    """The nightly search leaves old rows to the full search (2026-12-25): say so when that search is not installed, or
    has not finished a cycle for 21 days."""
    def show(unit, prop):
        try:
            p = subprocess.run(["systemctl", "--user", "show", unit, "-p", prop, "--value", "--timestamp=unix"],
                               capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            return ""
        return p.stdout.strip()

    try:
        p = subprocess.run(["systemctl", "--user", "is-enabled", "keeper-fullsearch.timer"], capture_output=True, text=True,
                           timeout=30)
    except subprocess.TimeoutExpired:
        return "systemctl did not answer about the full search"
    if p.stdout.strip() not in ("enabled", "enabled-runtime"):
        return "the full search (old rows, rows changed in place) is not installed"
    if show("keeper-fullsearch.timer", "ActiveState") != "active":
        return "the full search timer is installed but not running"
    result = show("keeper-fullsearch.service", "Result")
    if result and result != "success":  # killed (memory, time) or crashed: a slice exits 0 even when it stops early
        return "the last slice of the full search failed (%s)" % re.sub(r"[^a-z-]", "", result)[:20]
    try:
        with open(os.path.join(cfg["state_dir"], "plumber-full.json"), encoding="utf-8") as f:
            m = json.load(f)
    except (OSError, ValueError):
        # the day it was enabled (the link's own date survives a reboot; the timer's start time does not)
        try:
            since = os.lstat(FULL_TIMER_LINK).st_mtime
        except OSError:
            since = show("keeper-fullsearch.timer", "ActiveEnterTimestamp").lstrip("@")
            since = int(since) if since.isdigit() else now
        if now - since > 3 * DAY:
            return "the full search has not finished one slice in the 3 days since it was installed"
        return None  # installed, first slice not yet run
    # a slice 1 that never ended has a summary with "started" and no "last_slice" (written at its start since 2026-12-26)
    if not m.get("done_at") and now - (m.get("last_slice") or m.get("started") or now) > 3 * DAY:
        return "the full search has an open cycle and no slice for 3 days"
    if now - (m.get("done_at") or m.get("started") or now) > 21 * DAY:
        return "the full search has not finished a cycle for 21 days"
    return None


def plumber_running():
    p = subprocess.run(["systemctl", "--user", "show", "keeper-plumber.service", "-p", "ActiveState", "--value"], capture_output=True, text=True)
    return p.stdout.strip() in ("active", "activating", "deactivating")


def send(chat, line):
    params = json.dumps({"sessionKey": chat, "message": line, "label": "secret-scan"})
    for n in range(3):
        if n:
            time.sleep(60)
        try:
            p = subprocess.run(["openclaw", "gateway", "call", "chat.inject", "--timeout", "60000", "--params", params, "--json"],
                               capture_output=True, text=True, timeout=120)
        except (OSError, subprocess.TimeoutExpired):
            continue
        if p.returncode == 0 and '"ok": true' in p.stdout:
            return True
    return False


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--config")
    ap.add_argument("--print", action="store_true", dest="show")
    a = ap.parse_args(argv)
    cfg, now = keeperconf.load(a.config), time.time()
    wrong = [w for w in (plumber_problem(cfg, now, plumber_running()), requests_problem(cfg, now), not_read_problem(cfg), full_problem(cfg, now)) if w]
    if not wrong:
        print("all complete")
        return 0
    line = "⚠️ Secret scan, last night: %s. Report folder: `%s`" % ("; ".join(wrong), os.path.join(cfg["state_dir"], "reports").replace(keeperconf.HOME, "~", 1))
    print(line)
    if a.show:
        return 0
    chat = os.environ.get("KEEPER_ALARM_CHAT")
    if not chat or not send(chat, line):
        sys.stderr.write("NOT SENT\n")
        return 1
    print("sent")
    return 0


if __name__ == "__main__":
    sys.exit(main())
