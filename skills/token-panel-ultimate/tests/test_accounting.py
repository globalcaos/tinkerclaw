#!/usr/bin/env python3
"""Focused tests: the database takes accounting fields only, and the same usage is counted
once however often the collector runs. Temp dir, no network, no real database."""

import asyncio
import inspect
import json
import os
import sys
import tempfile
import types
from datetime import datetime
from pathlib import Path

SKILL = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL))
try:
    import httpx  # noqa: F401
except ImportError:  # the parsers import it at the top; no request is made here
    sys.modules["httpx"] = types.ModuleType("httpx")

import db
import secretstore

PASS = FAIL = 0
def check(cond, m, d=""):
    global PASS, FAIL
    if cond:
        PASS += 1; print(f"  \033[32mPASS\033[0m {m}")
    else:
        FAIL += 1; print(f"  \033[31mFAIL\033[0m {m}\n       {d}")

secretstore.get_secret = lambda provider: (None, None)

with tempfile.TemporaryDirectory() as td:
    T = Path(td)
    db.DEFAULT_DB_PATH = T / "data" / "budget.db"
    conn = db.get_connection()

    print("== nothing but accounting fields can be stored ==")
    for fn in (db.record_usage, db.record_manus_task):
        check("metadata" not in inspect.signature(fn).parameters, f"{fn.__name__} takes no free-form field")
    for table in ("usage_records", "manus_tasks"):
        cols = [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]
        check("metadata" not in cols and "description" not in cols, f"{table} has no free-form column", cols)

    print("== a stored credential is read only by the code that sends it ==")
    reads = []
    real_get, secretstore.get_secret = secretstore.get_secret, lambda provider: (reads.append(provider), (None, None))[1]
    for name in [m for m in sys.modules if m == "collector" or m.split(".")[0] == "parsers"]:
        del sys.modules[name]
    import collector as fresh
    c = fresh.BudgetCollector()
    c.gemini_parser.calculate_cost("gemini-2.5-flash", 1000, 1000)
    c.anthropic_parser.calculate_cost("claude-sonnet-4", 1000, 1000)
    c.print_status()
    check(reads == [], "starting the collector, pricing tokens and showing the status ask for no credential", reads)
    asyncio.run(c.fetch_anthropic_usage(days=1))
    check(set(reads) == {"anthropic-admin"}, "the usage report asks for the Admin key and no other", reads)
    senders = sorted(f.name for f in (SKILL / "parsers").glob("*.py") if "httpx" in f.read_text())
    check(senders == ["anthropic.py"], "one parser can send a request, and it is the Admin report", senders)
    secretstore.get_secret = real_get

    print("== a Manus task that is reported twice is counted once ==")
    db.record_manus_task(conn, "task-1", 10, status="running")
    db.record_manus_task(conn, "task-1", 25, status="completed")
    db.record_manus_task(conn, "task-2", 5)
    now = datetime.utcnow()
    month = {r["provider"]: r for r in db.get_monthly_summary(conn, now.year, now.month)}
    check(month["manus"]["credits"] == 30 and month["manus"]["requests"] == 2, "25 + 5 credits, 2 tasks", dict(month["manus"]))

    print("== the Admin API reports day totals: reading a day again replaces it ==")
    import collector as col
    c = col.BudgetCollector()
    day = {"model": "claude-sonnet-4", "input_tokens": 1_000_000, "output_tokens": 0}
    class FakeAdmin:
        def is_configured(self): return True
        calculate_cost = staticmethod(lambda model, i, o, r=0, w=0: i / 1_000_000 * 3)
        async def fetch_daily_usage(self, date): return [dict(day, date=date.strftime("%Y-%m-%d"))]
    c.anthropic_parser = FakeAdmin()
    asyncio.run(c.fetch_anthropic_usage())
    asyncio.run(c.fetch_anthropic_usage())
    day["input_tokens"] = 2_000_000
    asyncio.run(c.fetch_anthropic_usage())
    s = {r["provider"]: r for r in db.get_monthly_summary(c.conn, now.year, now.month)}["anthropic"]
    check(s["input_tokens"] == 2_000_000 and abs(s["cost_usd"] - 6) < 1e-9, "three reads of one day leave the last total", dict(s))
    n = c.conn.execute("SELECT COUNT(*) FROM usage_records WHERE provider='anthropic'").fetchone()[0]
    check(n == 1, "and one row", n)

    print("== the Admin API request and answer are the documented ones ==")
    from parsers import anthropic as pa
    asked = []
    class FakeClient:
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def get(self, url, **kw):
            asked.append((url, kw["params"], sorted(kw["headers"])))
            answer = {"data": [{"starting_at": "2026-01-02T00:00:00Z", "ending_at": "2026-01-03T00:00:00Z", "results": [
                {"model": "claude-opus-4-5", "uncached_input_tokens": 1500, "cache_read_input_tokens": 200, "output_tokens": 500,
                 "cache_creation": {"ephemeral_1h_input_tokens": 1000, "ephemeral_5m_input_tokens": 500}}]}],
                "has_more": False, "next_page": None}
            return types.SimpleNamespace(raise_for_status=lambda: None, json=lambda: answer)
    pa.httpx = types.SimpleNamespace(AsyncClient=FakeClient, HTTPError=OSError)
    got = asyncio.run(pa.AnthropicParser(admin_api_key="k").fetch_daily_usage(datetime(2026, 1, 2)))
    check(asked[0][0] == "https://api.anthropic.com/v1/organizations/usage_report/messages"
          and asked[0][1]["starting_at"] == "2026-01-02T00:00:00Z" and asked[0][1]["ending_at"] == "2026-01-03T00:00:00Z",
          "one day is asked of /v1/organizations/usage_report/messages", asked)
    check(got == [{"model": "claude-opus-4-5", "input_tokens": 1500, "output_tokens": 500, "cache_read_tokens": 200,
                   "cache_write_tokens": 1500, "date": "2026-01-02"}], "every token count of the answer is read", got)

    print("== a transcript line is counted once, also by a new process ==")
    sess = T / "agents" / "main" / "sessions"
    sess.mkdir(parents=True)
    log = sess / "s.jsonl"
    line = json.dumps({"role": "assistant", "model": "gemini-2.5-flash", "content": "private words",
                       "usage": {"input_tokens": 100, "output_tokens": 1}}) + "\n"
    log.write_text(line * 2)
    os.environ["TOKEN_PANEL_READ_TRANSCRIPTS"] = "1"
    def run():
        k = col.BudgetCollector()
        k.state_file = T / "data" / "collector-state.json"
        k.transcript_parser = col.TranscriptParser(sessions_dir=T / "agents")
        return k.scan_transcripts()
    first = run(); again = run()
    with log.open("a") as f: f.write(line)
    third = run()
    check((first, again, third) == (2, 0, 1), "2 lines, then none, then the 1 that was added", (first, again, third))
    state = (T / "data" / "collector-state.json")
    check(oct(state.stat().st_mode & 0o777) == "0o600" and "private" not in state.read_text(), "the state file is 0600 and holds no text")

print(f"\ntoken-panel-ultimate accounting: {PASS} passed, {FAIL} failed")
sys.exit(1 if FAIL else 0)
