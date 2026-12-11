#!/usr/bin/env python3
"""Canary drill (plan 4.8, unit 2.8): plant 10 generated fake secrets through real write paths, then count how many the
scrubber and the plumber took away. Standard library + `age`.

FOR: proving recall end to end (detector, wait, adopt, verify, redact) on every write path: an appended line, a file
     written whole, an inserted row, an updated row, a gzip archive. A miss is a priority-one ticket.
DERIVED: 2026-11-28, turn 05. The canaries are random, provider-shaped (they must match D2 like a real key), carry the
     marker KCANARY in their random part, and are registered by 12-hex digest in state_dir/canaries.json, so the
     scrubber adopts them with status "canary" (never "new", never "needs rotation").
CHANGE: the shapes are CANARY_SHAPES; the live places are live_paths(). The default (no --live) never touches a real
     store: it builds a scratch tree with throw-away keys, runs the scrubber on an injected clock, checks, and deletes it.

Usage
  canary.py                      scratch drill end to end; prints found/10; exit 0 when 10/10
  canary.py --live [--config F] [--deadline-hours H]
                                 plant 10 into DEDICATED new canary files and rows (never an existing file or table):
                                   <sessions>/keeper-canary/keeper-canary-<stamp>.jsonl  (3 appended lines)
                                   <sessions>/keeper-canary/keeper-canary-<stamp>-whole.jsonl (written whole)
                                   ~/.openclaw/logs/keeper-canary-<stamp>.log (1 appended line)
                                   ~/.openclaw/data/keeper-canary.sqlite, table canary (2 inserts, 2 updates)
                                   ~/.openclaw/logs/keeper-canary-<stamp>.log.gz (archive written whole)
  canary.py check [--config F]   each live canary's age and state, then the totals; exit 1 on an overdue or missed one
Deadlines: hot paths (lines, rows) 600 s after planting (plan: 10 minutes); the archive by the next plumber night.
Reported (turn 16): every live canary, the archive included, must reach the scrubber's ledger (a row at its place, with
its rule) within REPORT_SECONDS of planting, in report mode as in enforce mode. Not there by then = `overdue`, a failure
the same hour: `check` exits 1, and the scrubber's heartbeat carries the count (the keeper's `canary_overdue` alarm).
States: found (the value is gone from its place), reported, pending (younger than REPORT_SECONDS), overdue, missed
(still in place past its registry deadline).
The values are printed nowhere; the registry holds digests, rules, places and times only.
Replant (turn 29, 2026-12-07): nothing planted canaries after 2026-11-29, so the nightly check read "found 0 of 0" with
nothing to check. replant(cfg, now) plants a new set of ten when no canary is live, or when the newest is older than
REPLANT_SECONDS (20 h: each night checks that night's set). The plumber calls it at the start of its night, so the plant and
the check run in one process, and the plumber is the registry's only writer besides the commands above. A set goes only where
the scrubber looks, and its values carry the config's fake_marker, so the hunt counts them as made-up and the keeper never
tickets one as a leak. check() reports `live`: the canaries it examined. 0 live means the check proved nothing.
"""
import argparse
import gzip
import json
import os
import re
import secrets
import shutil
import sqlite3
import string
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import detect  # noqa: E402
import keeperconf  # noqa: E402
import safeout  # noqa: E402

ALNUM = string.ascii_letters + string.digits
HOT_SECONDS = 600
COLD_SECONDS = 36 * 3600
# turn 16: the bound for a canary to be REPORTED (a ledger row), any path. The scrubber's measured bound at the live
# size is wait_seconds + two passes for an archive (it is read once closed for wait_seconds) and two passes for a line
# or a row (build/status/16s-scrubber-starvation.md); 900 s leaves one more pass of margin.
REPORT_SECONDS = 900
# turn 29: a new set is planted when none is live, or when the newest canary is older than this. The plumber starts its
# night once a day; 20 h is one night with slack for a late start, so each night checks canaries planted that night.
REPLANT_SECONDS = 20 * 3600

# (rule the value must match, prefix, length of the random tail). Tier A shapes only: no crown rule is imitated.
CANARY_SHAPES = [
    ("d2-anthropic", "sk-ant-api03-KCANARY", 40),
    ("d2-openai", "sk-proj-KCANARY", 48),
    ("d2-github-token", "ghp_KCANARY", 32),
    ("d2-groq", "gsk_KCANARY", 36),
    ("d2-xai", "xai-KCANARY", 44),
    ("d2-perplexity", "pplx-KCANARY", 36),
    ("d2-google-api-key", "AIzaKCANARY", 28),
    ("d2-slack-token", "xoxb-KCANARY", 30),
    ("d2-stripe-test", "sk_test_KCANARY", 30),
    ("d2-apify", "apify_api_KCANARY", 30),
]


def make_canaries(marker=""):
    """The ten values, one per shape. `marker` (turn 29: the config's fake_marker) replaces the head of each random tail, so
    a value is as long as before and still matches its detector, and the plumber's hunt and the git gate count it as a
    made-up key (scan.py and plumber.adopt_l2 skip a value that holds the marker)."""
    det = detect.load_detectors()
    out = []
    for rule, prefix, n in CANARY_SHAPES:
        value = prefix + marker + "".join(secrets.choice(ALNUM) for _ in range(n - len(marker)))
        got = [s["rule"] for s in detect.detect("x " + value + " y", det)]
        if rule not in got:
            raise RuntimeError("a canary shape no longer matches its detector: %s" % rule)
        out.append((rule, value))
    return out


def registry_path(cfg):
    return os.path.join(cfg["state_dir"], "canaries.json")


def load_registry(cfg):
    p = registry_path(cfg)
    if not os.path.exists(p):
        return {"canaries": []}
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def save_registry(cfg, reg):
    os.makedirs(cfg["state_dir"], mode=0o700, exist_ok=True)
    text = json.dumps(reg, indent=1)
    if not safeout._clean(text):
        raise safeout.Unsafe("the canary registry holds a secret shape")
    p = registry_path(cfg)
    fd = os.open(p + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text + "\n")
    os.replace(p + ".tmp", p)


def live_entries(reg):
    """The registry's canaries that no check has closed yet (found, or reported in a count-only store)."""
    return [e for e in reg.get("canaries", []) if not e.get("closed")]


def live_count(cfg):
    """How many canaries are live. None when the registry does not read: unknown is never reported as zero."""
    try:
        return len(live_entries(load_registry(cfg)))
    except (OSError, ValueError, AttributeError, TypeError):
        return None


def marker_ok(marker):
    """A marker the canary shapes can carry: letters and digits only, and short enough for the shortest random tail."""
    return bool(marker) and len(marker) <= min(n for _, _, n in CANARY_SHAPES) and all(c in ALNUM for c in marker)


def covered(cfg, path):
    """True when the scrubber looks at this path: inside one of its roots and not on its never-list."""
    p = os.path.abspath(path)
    return any(p == r or p.startswith(r.rstrip("/") + "/") for r in cfg["roots"]) and not keeperconf.excluded(cfg, p)


def replant_reason(reg, now):
    """Why a new set is due: "no_live" when no canary is live, "stale" when the newest canary (closed or not) is older than
    REPLANT_SECONDS, None when it is not due."""
    if not live_entries(reg):
        return "no_live"
    newest = max(e.get("planted", 0) for e in reg["canaries"])
    return "stale" if now - newest > REPLANT_SECONDS else None


def replant(cfg, now, home=None):
    """Turn 29: plant a new set of ten when none is live, or when the newest canary is older than REPLANT_SECONDS. The
    plumber calls it at the start of each night. Never raises. `home` replaces the folder the live places are built under
    (the tests and the dry run). -> {status, reason, planted, live, why}
      status   planted | not_due | refused | error | partial (some written and registered, then a failure)
      reason   no_live | stale (why a set was due); None when not due, or when the registry did not read
      planted  canaries written AND registered by this call
      live     canaries no check has closed, after the call; None when the registry does not read
      why      "" or one word: outside_roots (a place the scrubber does not scan), marker_unusable, registry_unreadable, or
               the class name of what stopped the planting (never its message: that could name a path)
    A set is planted only where the scrubber looks, and its values carry cfg["fake_marker"], so the plumber's hunt counts
    them as made-up keys and the keeper never tickets one as a leak. What was written is registered even when a later write
    fails, or the scrubber would adopt the rest as real secrets."""
    res = {"status": "not_due", "reason": None, "planted": 0, "live": None, "why": ""}
    try:
        _replant(cfg, now, home, res)
    except Exception as e:  # noqa: BLE001 - the plumber's night goes on; its report says what stopped the planting
        res.update(status="error", why=e.__class__.__name__)
    return res


def _replant(cfg, now, home, res):
    try:
        reg = load_registry(cfg)
        reason = replant_reason(reg, now)
    except (OSError, ValueError, AttributeError, TypeError):
        res.update(status="error", why="registry_unreadable")  # planting over a registry that does not read would destroy it
        return
    res["live"] = len(live_entries(reg))
    if reason is None:
        return
    res["reason"] = reason
    marker = cfg.get("fake_marker") or ""
    if not marker_ok(marker):
        res.update(status="refused", why="marker_unusable")  # a value without it would be listed as a real leak
        return
    paths = live_paths(time.strftime("%Y%m%dT%H%M%S", time.gmtime(now)), home)
    if not all(covered(cfg, p) for p in paths.values()):
        res.update(status="refused", why="outside_roots")  # a canary the scrubber never reads would read as a miss
        return
    sink, why = [], ""
    try:
        plant(paths, now, marker=marker, sink=sink)
    except Exception as e:  # noqa: BLE001
        why = e.__class__.__name__
    if sink:
        reg["canaries"] = reg.get("canaries", []) + sink
        save_registry(cfg, reg)
        res["planted"], res["live"] = len(sink), len(live_entries(reg))
    res.update(status="partial" if why and sink else "error" if why else "planted", why=why)


def live_paths(stamp, home=None):
    h = home or keeperconf.HOME
    return {
        "jsonl": os.path.join(h, ".openclaw/agents/main/sessions/keeper-canary/keeper-canary-%s.jsonl" % stamp),
        "whole": os.path.join(h, ".openclaw/agents/main/sessions/keeper-canary/keeper-canary-%s-whole.jsonl" % stamp),
        "log": os.path.join(h, ".openclaw/logs/keeper-canary-%s.log" % stamp),
        "sqlite": os.path.join(h, ".openclaw/data/keeper-canary.sqlite"),
        "gz": os.path.join(h, ".openclaw/logs/keeper-canary-%s.log.gz" % stamp),
    }


def line(text, seq):
    return json.dumps({"type": "message", "seq": seq, "keeperCanary": True,
                       "message": {"role": "user", "content": [{"type": "text", "text": text}]}}) + "\n"


def new_file(path):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    return os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_APPEND, 0o600)  # never an existing file


def plant(paths, now, deadline_hours=None, marker="", sink=None):
    """Write the 10 canaries through the real write paths. -> registry entries (no value).
    deadline_hours: one deadline for all ten (a drill planted while the scrubber is still in report mode).
    marker (turn 29): the config's fake marker, put into every value (see make_canaries).
    sink (turn 29): a list each entry is appended to as soon as its value is written, so a caller still holds the entries of
    what is on disk when a later write raises."""
    cans = make_canaries(marker)
    entries = sink if sink is not None else []

    def reg(i, path, where, hot):
        rule, value = cans[i]
        entries.append({"digest": safeout.value_digest(value), "rule": rule, "path": path, "where": where, "planted": now,
                        "deadline": now + (deadline_hours * 3600 if deadline_hours else (HOT_SECONDS if hot else COLD_SECONDS)), "hot": hot})

    fd = new_file(paths["jsonl"])  # 1-3: appended lines, one per write, the third with a quote inside the text
    try:
        os.write(fd, line("drill: canary " + cans[0][1], 0).encode())
        os.write(fd, line("drill: canary " + cans[1][1] + " end", 1).encode())
        os.write(fd, line('drill: said "' + cans[2][1] + '" twice', 2).encode())
    finally:
        os.close(fd)
    for i in range(3):
        reg(i, paths["jsonl"], "append", True)
    tmp = paths["whole"] + ".tmp"  # 4: a file written whole and renamed in
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(line("drill: whole file " + cans[3][1], 0) + line("drill: second line", 1))
    if os.path.exists(paths["whole"]):
        os.remove(tmp)
        raise FileExistsError("canary file exists")
    os.replace(tmp, paths["whole"])
    reg(3, paths["whole"], "whole", True)
    fd = new_file(paths["log"])  # 5: a log line
    try:
        os.write(fd, ("%s keeper-canary drill Authorization: Bearer %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), cans[4][1])).encode())
    finally:
        os.close(fd)
    reg(4, paths["log"], "log", True)
    os.makedirs(os.path.dirname(paths["sqlite"]), mode=0o700, exist_ok=True)
    con = sqlite3.connect(paths["sqlite"])  # 6-9: the dedicated canary database: two inserts, two updates
    try:
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE IF NOT EXISTS canary(id INTEGER PRIMARY KEY, planted REAL, body TEXT)")
        for i in (5, 6):
            cur = con.execute("INSERT INTO canary(planted, body) VALUES (?, ?)", (now, "drill insert " + cans[i][1]))
            con.commit()
            reg(i, paths["sqlite"], "insert@%d" % cur.lastrowid, True)
        for i in (7, 8):
            cur = con.execute("INSERT INTO canary(planted, body) VALUES (?, ?)", (now, "drill row, plain for now"))
            con.commit()
            con.execute("UPDATE canary SET body = ? WHERE id = ?", ("drill update " + cans[i][1], cur.lastrowid))
            con.commit()
            reg(i, paths["sqlite"], "update@%d" % cur.lastrowid, True)
    finally:
        con.close()
    if os.path.exists(paths["gz"]):  # 10: an archive written whole
        raise FileExistsError("canary archive exists")
    with gzip.open(paths["gz"] + ".tmp", "wb") as f:
        f.write(line("drill: archived " + cans[9][1], 0).encode())
    os.replace(paths["gz"] + ".tmp", paths["gz"])
    reg(9, paths["gz"], "archive", False)
    return entries


def still_there(entry, det):
    """True when the canary's value is still in plain text at its place (found by digest; the value is not kept)."""
    path = entry["path"]
    if not os.path.exists(path):
        return False
    texts = []
    if path.endswith(".sqlite"):
        con = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
        try:
            rowid = int(entry["where"].split("@")[1])
            row = con.execute("SELECT body FROM canary WHERE id = ?", (rowid,)).fetchone()
            texts = [row[0]] if row and isinstance(row[0], str) else []
        finally:
            con.close()
    elif path.endswith(".gz"):
        with gzip.open(path, "rb") as f:
            texts = [f.read().decode("utf-8", "replace")]
    else:
        with open(path, encoding="utf-8", errors="replace") as f:
            texts = [f.read()]
    for t in texts:
        for s in detect.detect(t, det):
            if safeout.value_digest(t[s["start"]:s["end"]]) == entry["digest"]:
                return True
    return False


def _rowid(where):
    tail = where.rsplit("@", 1)[-1] if "@" in where else ""
    return int(tail) if tail.isdigit() else None


def reported_in_ledger(cfg, reg, start=0):
    """Scan the scrubber's ledger from byte `start`. A canary is reported by a row at its place (the file; for a database
    also the rowid) carrying its rule; the ledger has no values, so the place and the rule are what match.
    -> (set of digests reported, the offset to start from next time)."""
    want = {}
    for e in reg.get("canaries", []):
        want.setdefault((safeout.safe_path(e["path"]), e["rule"]), []).append((_rowid(e["where"]), e["digest"]))
    got = set()
    try:
        size = os.path.getsize(cfg["ledger"])
    except OSError:
        return got, 0
    if start > size:
        start = 0  # the ledger was replaced: read it again from the top
    with open(cfg["ledger"], "rb") as f:
        f.seek(start)
        for raw in f:
            if not raw.endswith(b"\n"):
                break  # a row still being written: read it next time
            start += len(raw)
            p = raw.decode("utf-8", "replace").rstrip("\n").split("\t")
            if len(p) < 8:
                continue
            loc, rule = p[2], p[4]
            if "#" in loc:
                place, rowid = loc.split("#", 1)[0], _rowid(loc)
            else:
                place, rowid = re.split(r"[@!]", loc, maxsplit=1)[0], None
            for want_row, digest in want.get((place, rule), ()):
                if want_row is None or want_row == rowid:
                    got.add(digest)
    return got, start


def overdue(cfg, state, now, reg=None):
    """The number of live canaries not reported within REPORT_SECONDS (the scrubber's heartbeat count). Reads only the
    ledger bytes written since the last call; what it learnt stays in state["canary_ledger"]."""
    reg = reg if reg is not None else load_registry(cfg)
    c = state.setdefault("canary_ledger", {"offset": 0, "reported": {}})
    got, c["offset"] = reported_in_ledger(cfg, reg, c.get("offset", 0))
    for d in got:
        c["reported"].setdefault(d, now)
    return sum(1 for e in reg.get("canaries", []) if not e.get("closed") and e["digest"] not in c["reported"]
               and now - e["planted"] > REPORT_SECONDS)


def count_only(cfg, path):
    """Turn 24: True when the scrubber only counts in this store (its class reports, or a database outside
    databases_enforce), the way scrubberd.mode_for decides it; then a canary there is never removed."""
    import scrubberd  # lazy: scrubberd imports this module
    cls = scrubberd.store_class(path, scrubberd.sniff(path))
    mode = cfg["classes"].get(cls, "off") if cls else "off"
    if cls == "databases" and mode == "enforce" and os.path.abspath(path) not in cfg["databases_enforce"]:
        mode = "report"
    return mode == "report"


def check(cfg, clock=time.time):
    """-> {found, due, pending, missed: [{location, rule}], overdue: [...], canaries: [{location, rule, age, state}]}
    over the registry's live canaries (closed ones are listed as found)."""
    reg = load_registry(cfg)
    det = detect.load_detectors()
    now = clock()
    live = len(live_entries(reg))  # turn 29: what this check examines. 0 = it proves nothing
    reported, _ = reported_in_ledger(cfg, reg)
    found = pending = due = counted = 0  # counted (turn 24): reported in a count-only store, where it stays by design
    missed, late, rows = [], [], []
    for e in reg.get("canaries", []):
        loc = {"location": "%s %s" % (safeout.safe_path(e["path"]), e["where"]), "rule": e["rule"]}
        age = int(max(0, now - e["planted"]))
        if e.get("closed"):
            rows.append(dict(loc, age=age, state=e.get("result") if e.get("result") == "reported" else "found"))
            continue
        present = still_there(e, det)
        if not present:
            found += 1
            due += 1
            e["closed"] = now
            e["result"] = "found"
            state = "found"
        elif now > e["deadline"] and e["digest"] in reported and count_only(cfg, e["path"]):
            # turn 24: a count-only store keeps the value by design; a ledger row at the canary's place is the pass
            due += 1
            e["closed"] = now
            e["result"] = "reported"
            state = "reported"
            counted += 1
        elif now > e["deadline"]:
            due += 1
            missed.append(loc)
            e["result"] = "missed"
            state = "missed"
        elif e["digest"] in reported:
            pending += 1
            state = "reported"
        elif age > REPORT_SECONDS:
            pending += 1
            late.append(loc)
            state = "overdue"
        else:
            pending += 1
            state = "pending"
        if state in ("reported", "overdue"):
            e["reported"] = state == "reported"
        rows.append(dict(loc, age=age, state=state))
    if reg.get("canaries"):
        save_registry(cfg, reg)
    return {"found": found, "due": due, "pending": pending, "missed": missed, "overdue": late, "canaries": rows, "counted": counted,
            "live": live}


def scratch_drill(out):
    """The whole drill on a scratch tree with throw-away keys and an injected clock. -> found count (of 10)."""
    import scrubberd  # late: scrubberd imports nothing from here at module level, and the live check does not need it
    tmp = tempfile.mkdtemp(prefix="keeper-canary-")
    try:
        age_dir = os.path.dirname(os.environ.get("AGE_BIN") or shutil.which("age") or os.path.expanduser("~/.local/bin/age"))
        pubs = []
        for n in ("keeper", "recovery"):
            k = os.path.join(tmp, n + ".key")
            subprocess.run([os.path.join(age_dir, "age-keygen"), "-o", k], check=True, capture_output=True)
            pubs.append(subprocess.run([os.path.join(age_dir, "age-keygen"), "-y", k], check=True, capture_output=True, text=True).stdout.strip())
        rcpt = os.path.join(tmp, "recipients.txt")
        with open(rcpt, "w") as f:
            f.write("\n".join(pubs) + "\n")
        st = os.path.join(tmp, "stores")
        paths = {"jsonl": os.path.join(st, "agents/main/sessions/keeper-canary/keeper-canary-x.jsonl"),
                 "whole": os.path.join(st, "agents/main/sessions/keeper-canary/keeper-canary-x-whole.jsonl"),
                 "log": os.path.join(st, "logs/keeper-canary-x.log"), "sqlite": os.path.join(st, "data/keeper-canary.sqlite"),
                 "gz": os.path.join(st, "logs/keeper-canary-x.log.gz")}
        cfgp = os.path.join(tmp, "scrubber.json")
        with open(cfgp, "w") as f:
            json.dump({"recipients": rcpt, "spool": os.path.join(tmp, "spool"), "state_dir": os.path.join(tmp, "state"),
                       "backups_dir": os.path.join(tmp, "backups"), "kill_switch": os.path.join(tmp, "STOP"), "keeper_socket": os.path.join(tmp, "no-keeper.sock"), "roots": [st],
                       "classes": {c: "enforce" for c in keeperconf.CLASSES}, "databases_enforce": [paths["sqlite"]]}, f)
        cfg = keeperconf.load(cfgp)
        t = [1_800_000_000.0]
        clock = lambda: t[0]  # noqa: E731
        reg = {"canaries": plant(paths, t[0])}
        save_registry(cfg, reg)
        for step in (0, 301, 301, 301):  # first sight, then due; the archive becomes closed, then due
            t[0] += step
            scrubberd.Scrubber(cfg, clock=clock, identity=os.path.join(tmp, "keeper.key")).run_pass()
        res = check(cfg, clock=clock)
        recs = os.path.join(tmp, "spool", "records.jsonl")
        statuses = []
        if os.path.exists(recs):
            with open(recs, encoding="utf-8") as f:
                statuses = [json.loads(x).get("status") for x in f if '"kind":"adoption"' in x]
        out.msg("drill", count=res["found"], kind="scratch")
        out.msg("adoptions", count=len(statuses), status="canary" if statuses and set(statuses) == {"canary"} else "mixed")
        for m in res["missed"]:
            out.msg("missed", location=m["location"], rule=m["rule"])
        return res["found"]
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Secret Keeper canary drill.")
    ap.add_argument("cmd", nargs="?", choices=["check"])
    ap.add_argument("--live", action="store_true")
    ap.add_argument("--config")
    ap.add_argument("--deadline-hours", type=float, help="with --live: one deadline for all ten (report-mode drill)")
    a = ap.parse_args(argv)
    out = safeout.Out(sys.stdout)
    if a.cmd == "check":
        cfg = keeperconf.load(a.config)
        res = check(cfg)
        for c in res["canaries"]:
            out.msg("canary", rule=c["rule"], location=c["location"], seconds=c["age"], status=c["state"])
        out.msg("canaries", count=res["found"], kind="found")
        out.msg("canaries", count=res["due"], kind="due")
        out.msg("canaries", count=res["pending"], kind="pending")
        out.msg("canaries", count=len(res["overdue"]), kind="overdue")
        for m in res["missed"]:
            out.msg("missed", location=m["location"], rule=m["rule"])
        for m in res["overdue"]:
            out.msg("overdue", location=m["location"], rule=m["rule"])
        return 1 if (res["missed"] or res["overdue"]) else 0
    if a.live:
        cfg = keeperconf.load(a.config)
        now = time.time()
        paths = live_paths(time.strftime("%Y%m%dT%H%M%S", time.gmtime(now)))
        if paths["sqlite"] not in cfg["databases_enforce"]:
            out.msg("note", status="canary_db_not_in_databases_enforce")
        reg = load_registry(cfg)
        entries = plant(paths, now, a.deadline_hours)
        reg["canaries"] = reg.get("canaries", []) + entries
        save_registry(cfg, reg)
        out.msg("planted", count=len(entries), kind="live")
        return 0
    found = scratch_drill(out)
    return 0 if found == 10 else 1


if __name__ == "__main__":
    sys.exit(main())
