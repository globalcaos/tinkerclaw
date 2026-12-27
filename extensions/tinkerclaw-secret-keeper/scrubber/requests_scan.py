#!/usr/bin/env python3
"""The plumber's second worker: secrets inside the model-call ledger's compressed requests. Standard library only.

FOR: scan.py skips gzip values in databases, so nothing ever looked inside the requests and answers the ledger keeps.
     This reads them, report-only like every database: it never changes the ledger.
DERIVED: 2026-12-21. The nightly pass had stopped at its 6 h limit since 12-09 on this one file; so this is a worker of its
     own, after the pass and the nightly backup, with its own limits, and it can never stop the rest.
CHANGE: a new layout of the ledger changes the functions under "the ledger's layout", nothing else. Two are known: the whole
     request in calls.request_gz, and (planned for 2026-12-24) its texts once each in `parts`, listed by calls.request_parts.

One run
  1. waits until the plumber and the nightly backup are both done (up to --wait-minutes)
  2. NEW: every call after the last run's newest one, up to the newest id at the start (at most --new-minutes)
     then the texts of `parts` the same way
  3. BACKLOG: from the first run's newest id downwards, at most --backlog-minutes and never past --until HH:MM
  It stops within a few calls when either job starts, on SIGTERM and on the kill switch.

Findings: scan.py's own ledger rows, store "llm-ledger". A finished file is renamed into plumber/<date>-requests/, where the
next plumber night counts it; only then does requests-state.json move on. A run that dies repeats at most PUBLISH_SECONDS.
A string already read in this run is not read again (one conversation sends itself again with every call): a secret is
listed at the first call that shows it, not at every repeat. The record of those strings is in memory only.
A call that says it had a text which is not where this code looks is never "clean": it goes on the list `not_read`, every run
tries it again, and plumber_alarm.py tells the chat while the list is not empty.
Exit 0: all new calls read. 3: not (requests-state.json says why; plumber_alarm.py reads it).
"""
import argparse
import datetime
import glob
import gzip
import hashlib
import io
import json
import os
import signal
import sqlite3
import subprocess
import sys
import time
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import detect  # noqa: E402
import keeperconf  # noqa: E402
import safeout  # noqa: E402
import scan  # noqa: E402

LEDGER = "~/.openclaw/forensic/llm-ledger.sqlite"
STORE = "llm-ledger"
PUBLISH_SECONDS = 300
SEEN_CAP = 1_500_000  # strings remembered in one run, about 150 MB
BUSY_CHECK_SECONDS = 20


# ---- the ledger's layout: the only functions that know it
def _open(path):
    return sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=30)


def newest_id(path, table="calls"):
    con = _open(path)
    try:
        if not _columns(con, table):
            return 0
        return con.execute("SELECT max(id) FROM %s" % table).fetchone()[0] or 0
    finally:
        con.close()


def _columns(con, table):
    return {r[1] for r in con.execute("PRAGMA table_info(%s)" % table)}


def _rows(con, columns, table, low, high, down):
    """low < id <= high, by id. A few rows per read, so the ledger's writer is never held up by an open read."""
    while low < high:
        rows = con.execute("SELECT id, %s FROM %s WHERE id > ? AND id <= ? ORDER BY id %s LIMIT 20"
                           % (", ".join(columns), table, "DESC" if down else "ASC"), (low, high)).fetchall()
        if not rows:
            return
        yield from rows
        if down:
            high = rows[-1][0] - 1
        else:
            low = rows[-1][0]


def _parts_known(con, blob, known):
    """Is this request_parts the layout described on 2026-12-21, with every text it names in the parts table? Then
    part_bodies() reads those texts, each once. `known`: part ids already seen to exist."""
    try:
        doc = json.loads(gzip.decompress(blob))
        if doc.pop("v") != 1 or not set(doc) <= {"systemPrompt", "messages", "tools"}:
            return False
        named = set()
        for v in doc.values():
            named.update(v if isinstance(v, list) else [] if v is None else [v])
        if not all(type(n) is int for n in named):
            return False
    except (OSError, EOFError, zlib.error, ValueError, KeyError, TypeError, AttributeError):
        return False
    for n in named - known:
        if con.execute("SELECT 1 FROM parts WHERE id = ?", (n,)).fetchone() is None:
            return False
        known.add(n)
    return True


def bodies(path, low, high, down=False):
    """-> (id, [(column, gzip bytes), ...]) for every call with low < id <= high, by id, downwards when `down`.
    None in place of the list: the row says there was a request or an answer, and it is not where this code looks."""
    con = _open(path)
    try:
        split = "request_parts" in _columns(con, "calls") and "gz" in _columns(con, "parts")
        columns = ("request_gz", "request_bytes", "response_gz", "response_bytes") + (("request_parts",) if split else ())
        known = set()
        for call, req, req_size, resp, resp_size, *parts in _rows(con, columns, "calls", low, high, down):
            lost = (not resp and resp_size) or (not req and req_size and not (parts and parts[0] and _parts_known(con, parts[0], known)))
            yield call, None if lost else [(c, b) for c, b in (("calls.request_gz", req), ("calls.response_gz", resp)) if b]
    finally:
        con.close()


def part_bodies(path, low, high, down=False):
    """The same for the parts table: every text of the newer calls' requests, stored once."""
    con = _open(path)
    try:
        for part, blob in _rows(con, ("gz",), "parts", low, high, down):
            yield part, [("parts.gz", blob)]
    finally:
        con.close()


# ---- reading one body
def scan_body(run, batch, seen, path, call, column, blob):
    where = "%s#%s" % (safeout.safe_path(path), column)
    if not blob:
        raise EOFError  # a part without its text
    with gzip.GzipFile(fileobj=io.BytesIO(blob)) as f:
        raw = f.read(scan.JSON_DOC_LIMIT + 1)
        if len(raw) > scan.JSON_DOC_LIMIT:  # too big to parse: as text in windows, as written and with escapes decoded
            batch.flush()

            def chunks():
                yield raw
                yield from iter(lambda: f.read(scan.TEXT_BLOCK), b"")
            run.bytes_read += scan.scan_stream(run, chunks(), 0, lambda byte: "%s@%d" % (where, call), STORE, "db", "gz",
                                               json_escapes=True, raw_too=True)
            return
    run.bytes_read += len(raw)
    text = raw.decode("utf-8", "replace")
    try:
        strings = scan.leaves(json.loads(text))
    except ValueError:  # a body stored as plain text
        strings = [((), text)]
    for parts, s in strings:
        h = hashlib.blake2b(s.encode("utf-8", "replace"), digest_size=12).digest()
        if h in seen:
            continue
        if len(seen) >= SEEN_CAP:
            seen.clear()
        seen.add(h)
        batch.add(s, (where, call, parts))


# ---- the worker
def other_job_running():
    """The plumber's pass or a nightly backup, however it was started."""
    p = subprocess.run(["systemctl", "--user", "show", "keeper-plumber.service", "-p", "ActiveState", "--value"], capture_output=True, text=True)
    if p.stdout.strip() in ("active", "activating", "deactivating"):
        return True
    # a shell that RUNS the script, not one that only mentions it
    return subprocess.run(["pgrep", "-f", r"^(\S*/)?(ba)?sh \S*nightly-backup\.sh"], capture_output=True).returncode == 0


class Worker:
    def __init__(self, cfg, ledger, busy=other_job_running, clock=time.time):
        self.cfg, self.ledger, self.busy, self.clock = cfg, ledger, busy, clock
        self.state_path = os.path.join(cfg["state_dir"], "requests-state.json")
        self.work = os.path.join(cfg["state_dir"], "requests-work")  # not under plumber/: an unfinished file is never counted
        self.state = {"first": None, "hi": 0, "lo": 0, "unreadable": 0, "unreadable_ids": [], "backlog_moved": None, "parts_hi": 0, "not_read": []}
        if os.path.exists(self.state_path):
            with open(self.state_path, encoding="utf-8") as f:
                self.state.update(json.load(f))
        self.det = detect.load_detectors()
        self.seen = set()
        self.told_to_stop = False
        self.checked = 0.0
        self.run = None

    def save(self):
        tmp = self.state_path + ".tmp"
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
            json.dump(self.state, f, indent=1, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.state_path)

    def why_stop(self, deadline):
        """A reason to stop now, or None. Asked before every call."""
        now = self.clock()
        if self.told_to_stop:
            return "told_to_stop"
        if now >= deadline:
            return "time_limit"
        if now - self.checked >= BUSY_CHECK_SECONDS:
            self.checked = now
            if os.path.exists(self.cfg["kill_switch"]):
                return "kill_switch"
            if self.busy():
                return "other_job_started"
        return None

    def begin(self):
        os.makedirs(self.work, mode=0o700, exist_ok=True)
        for left in glob.glob(os.path.join(self.work, "ledger-*.tsv")):
            os.remove(left)  # a run that died: the state did not move, so its calls are read again
        self.run = scan.Run(self.work, self.det, fake_marker=self.cfg.get("fake_marker") or "")
        self.batch = scan.Batch(self.run, STORE, "db", "gz")
        self.began = self.clock()

    def publish(self, **moved):
        """Findings on disk under their final name first, then the state."""
        self.batch.flush()
        run = self.run
        run.ledger.flush()
        os.fsync(run.ledger.fileno())
        run.ledger.close()
        run.distinct.close()
        if run.total:
            out = os.path.join(self.cfg["state_dir"], "plumber", time.strftime("%Y-%m-%d", time.gmtime(self.clock())) + "-requests")
            os.makedirs(out, mode=0o700, exist_ok=True)
            os.chmod(run.ledger_path, 0o600)
            os.replace(run.ledger_path, os.path.join(out, os.path.basename(run.ledger_path)))
            fd = os.open(out, os.O_RDONLY)
            os.fsync(fd)
            os.close(fd)
        else:
            os.remove(run.ledger_path)
        self.state.update(moved)
        self.save()
        self.run = None

    def not_read(self, call):
        """Put a call on the list, kept as [first, last] ranges."""
        ranges = self.state["not_read"]
        if ranges and call == ranges[-1][1] + 1:
            ranges[-1][1] = call
        elif ranges and call == ranges[-1][0] - 1:
            ranges[-1][0] = call
        else:
            ranges.append([call, call])

    def read(self, call, cells):
        for column, blob in cells:
            try:
                scan_body(self.run, self.batch, self.seen, self.ledger, call, column, blob)
            except (OSError, EOFError, zlib.error, TypeError, RecursionError):  # damaged: counted and named by id, never fatal
                self.state["unreadable"] += 1
                self.state["unreadable_ids"] = (self.state["unreadable_ids"] + [call])[-200:]

    def retry(self, pending, deadline):
        """The calls earlier runs could not read, once more. -> why it stopped, or None at the end."""
        self.begin()
        why = None
        for i, (first, last) in enumerate(pending):
            for call, cells in bodies(self.ledger, first - 1, last):
                why = self.why_stop(deadline)
                if why:
                    break
                if cells is None:
                    self.not_read(call)
                else:
                    self.read(call, cells)
            if why:  # the rest of the list stays as it was
                self.state["not_read"] += [[call, last]] + pending[i + 1:]
                break
        self.publish()
        return why

    def span(self, source, low, high, down, deadline, key):
        """Read low < id <= high of one table. state[key] follows what is read. -> why it stopped, or None at the end."""
        self.begin()
        at, why, n = None, None, 0
        for call, cells in source(self.ledger, low, high, down):
            why = self.why_stop(deadline)
            if why:
                break
            if cells is None:
                self.not_read(call)  # nothing of it is read, so nothing is listed twice when a later run can
            else:
                self.read(call, cells)
            n += 1
            at = call - 1 if down else call
            if self.clock() - self.began >= PUBLISH_SECONDS:
                self.publish(**{key: at})
                self.begin()
        if why is None:  # the end: ids without a row count as read
            at = low if down else high
        self.publish(**({key: at} if at is not None else {}))
        self.state[key + "_calls_last_run"] = n
        return why

    def go(self, wait_seconds, new_seconds, backlog_seconds, until):
        t0 = self.clock()
        st = self.state
        st.update(started=int(t0), result="running", backlog_stop=None)
        self.save()
        result = self.new_part(t0 + wait_seconds, new_seconds)
        if result is None:
            st["new_done"] = int(self.clock())
            self.save()
            if st["lo"] > 0:
                before = st["lo"]
                st["backlog_stop"] = self.span(bodies, 0, st["lo"], True, min(self.clock() + backlog_seconds, until), "lo") or "end"
                if st["lo"] < before:
                    st["backlog_moved"] = int(self.clock())
        st.update(result=result or "new_read", ended=int(self.clock()))
        self.save()
        return 3 if result or st["not_read"] else 0

    def new_part(self, wait_until, seconds):
        while self.busy():
            if self.told_to_stop or self.clock() >= wait_until:
                return "no_free_time"
            time.sleep(30)
        if os.path.exists(self.cfg["kill_switch"]):
            return "kill_switch"
        newest = newest_id(self.ledger)
        if self.state["first"] is None:  # the first run: everything there is becomes the backlog
            self.state.update(first=newest, hi=newest, lo=newest)
            self.save()
        if newest < self.state["hi"]:
            return "ledger_went_back"  # another file under the same name: the marks say nothing about it
        parts = newest_id(self.ledger, "parts")  # after `newest`: a call's texts are stored with it, so none is missed
        if parts < self.state["parts_hi"]:
            return "ledger_went_back"
        self.state["target"] = newest
        deadline = self.clock() + seconds
        pending, self.state["not_read"] = self.state["not_read"], []
        return (self.retry(pending, deadline) if pending else None) \
            or self.span(bodies, self.state["hi"], newest, False, deadline, "hi") \
            or self.span(part_bodies, self.state["parts_hi"], parts, False, deadline, "parts_hi")


def calls_not_read(state):
    return sum(last - first + 1 for first, last in state.get("not_read") or [])


def next_time(hhmm, now):
    h, m = map(int, hhmm.split(":"))
    d = datetime.datetime.fromtimestamp(now).replace(hour=h, minute=m, second=0, microsecond=0)
    return d.timestamp()  # already past today: the backlog gets no time


def main(argv=None):
    ap = argparse.ArgumentParser(description="Secrets inside the call ledger's compressed requests (report only).")
    ap.add_argument("--config")
    ap.add_argument("--ledger", default=LEDGER)
    ap.add_argument("--wait-minutes", type=float, default=300)
    ap.add_argument("--new-minutes", type=float, default=60)
    ap.add_argument("--backlog-minutes", type=float, default=150)
    ap.add_argument("--until", default="10:00", help="the backlog never runs past this time of day")
    a = ap.parse_args(argv)
    try:
        w = Worker(keeperconf.load(a.config), keeperconf.expand(a.ledger))
        signal.signal(signal.SIGTERM, lambda *_: setattr(w, "told_to_stop", True))
        rc = w.go(a.wait_minutes * 60, a.new_minutes * 60, a.backlog_minutes * 60, next_time(a.until, time.time()))
        out = safeout.Out(sys.stdout)
        out.counters("requests", {"exit": rc, "newest_read": w.state["hi"], "backlog_ids_left": w.state["lo"], "unreadable": w.state["unreadable"],
                                  "not_read": calls_not_read(w.state)})
        return rc
    except (keeperconf.ConfigError, safeout.Unsafe, sqlite3.Error, OSError, ValueError) as e:
        sys.stderr.write("STOPPED: %s\n" % e.__class__.__name__)
        return 3


if __name__ == "__main__":
    sys.exit(main())
