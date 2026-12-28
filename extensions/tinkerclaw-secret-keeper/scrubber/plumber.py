#!/usr/bin/env python3
"""The plumber, part 1 (plan 4.8): the nightly hunt. Standard library + `age` + git.

FOR: everything the 60 s scrubber does not finish or cannot see: (L1) secrets in stores, through the scrubber's own
     adopt/redact path with no time limit; (L2) secrets in config and code that something reads: a ticket, the file is
     NEVER edited; (L3) secrets already pushed (commits on remote-tracking refs): a list for the rotation round;
     (L4) suspects (D3): a masked list for the architect. Then the canary check, and a report of counts only.
DERIVED: 2026-11-28, turn 05. Sorting: scan.py (turn 02/04) classes; redaction: scrubberd.py; canaries: canary.py.
     2026-12-04, turn 27 (the first night was killed at the unit's MemoryMax): memory does not grow with files or
     findings. The scrubber's pass runs in a child process, findings go through a temporary database, git is read as a
     stream, and a night that was stopped or killed loses nothing: the next one reports its ledgers.
     Turn 28: a night is "complete" only when both the scrubber's pass and the hunt reached their end. A pass that dies
     no longer abandons the night: the hunt and the report still run, and the report says how it died.
     2026-12-07, turn 29 ("canaries found 0 of 0" read as a clean night): the night begins with canary.replant(), and
     the report, the heartbeat and the review prompt say how many canaries were live at the check; 0 is said loudly.
CHANGE: roots, config roots and repositories are in ~/.config/keeper/scrubber.json (keeperconf.py).

Usage
  plumber.py full [--seconds N]                           one slice of the rare full search (full_search()); exit 0, 3 on error
  plumber.py triage --location L --rule R --verdict real|false --how TEXT   one judged find into triage.tsv (no value)
  plumber.py run [--config FILE] [--full] [--since ISO]   one night; exit 0, or 1 when a canary was missed, 3 on error
                                                          or when the night did not complete (stopped, the hunt cut
                                                          short, or the scrubber's pass died). 3 ranks above 1: the
                                                          keeper counts "missed_canary" as a night that ran to its end

Outputs (state_dir = ~/.local/state/keeper by default; nothing here holds a value):
  reports/plumber-report-YYYY-MM-DD.md    counts by class, store, rule and writer; canary recall; open tickets.
                                          Turn 29: rows "canaries planted tonight" and "canaries live at tonight's
                                          check"; sections NO LIVE CANARIES (the check examined none) and CANARY
                                          REPLANT FAILED (the replant was refused, failed or planted part of a set)
  reports/l3-YYYY-MM-DD.json              repository, commit (12 hex), path, rule
  reports/l4-YYYY-MM-DD.json              location, rule (masked: no character of the value)
  tickets/<id>.json                       one per L2 finding: file, line, rule, proposed verb, opened, status
  plumber/<date>/ledger-*.tsv             scan.py's own ledger of the night (locations, rules, 12-hex digests >= 20 chars)
  plumber/<date>/ledger-*.tsv.reported    empty: a finished report has counted that ledger
The cron review turn (install/plumber-review-prompt.txt) reads the report and the tickets only.
"""
import argparse
import datetime
import glob
import hashlib
import itertools
import json
import os
import re
import signal
import sqlite3
import subprocess
import sys
import textwrap
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import adopt  # noqa: E402
import canary  # noqa: E402
import plumber_alarm  # noqa: E402
import detect  # noqa: E402
import keeperconf  # noqa: E402
import safeout  # noqa: E402
import scan  # noqa: E402
import scrubberd  # noqa: E402

GIT_SECONDS = 1800  # a git log that takes longer is stopped and its repository counted as not readable

VERBS = [
    (r"openclaw\.json$", "move the value to ~/.openclaw/.env with install/move-config-keys.py; keep an env reference"),
    (r"\.(service|timer)$", "EnvironmentFile= pointing at a 0600 file outside git"),
    (r"\.(sh|py|mjs|js|ts)$", "read the value from the environment or a keeper verb; never a literal"),
    (r"(^|/)\.(bash|zsh)_history$", "history line: delete it from the history file by hand (the architect), then rotate if live"),
    (r".", "move the value out of the file into ~/.openclaw/.env or a keeper verb"),
]


def utc_iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def proposed_verb(path):
    for pat, verb in VERBS:
        if re.search(pat, path):
            return verb
    return VERBS[-1][1]


def line_of(path, byte):
    """1-based line number of a byte offset in a file, counted a chunk at a time: the file may be large."""
    try:
        line, left = 1, byte
        with open(path, "rb") as f:
            while left > 0:
                chunk = f.read(min(left, 1 << 20))
                if not chunk:
                    break
                line += chunk.count(b"\n")
                left -= len(chunk)
        return line
    except OSError:
        return 0


def ledgers_to_report(state_dir, out_dir):
    """Tonight's ledgers, and every earlier one no finished report has counted (a night that was killed or stopped).
    Oldest first."""
    found = glob.glob(os.path.join(state_dir, "plumber", "*", "ledger-*.tsv"))
    return sorted((p for p in found if os.path.dirname(p) == out_dir or not os.path.exists(p + ".reported")), key=os.path.basename)


def load_ledgers(work, paths, keep):
    """The ledgers' rows into table `found` of the work database, a line at a time. keep(file) says whether it is in
    scope. The same finding in two ledgers (a file read again after a stopped night) counts once; twice in one, twice."""
    work.execute("CREATE TABLE row(ledger INTEGER, store TEXT, location TEXT, rule TEXT, class TEXT, writer TEXT, digest TEXT, view TEXT, abs TEXT)")
    work.execute("BEGIN")
    for i, path in enumerate(paths):
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                p = line.rstrip("\n").split("\t")
                if len(p) < 8 or not line.endswith("\n"):
                    continue  # a line a kill cut short
                ap = re.split(r"[@#!]", p[2])[0].replace("~", keeperconf.HOME, 1)
                if keep(ap):
                    work.execute("INSERT INTO row VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", (i, p[1], p[2], p[3], p[4], p[5], p[6], p[7], ap))
    work.execute("COMMIT")
    work.execute("""CREATE TABLE found AS
        SELECT min(first) AS first, store, location, rule, class, abs, max(n) AS n FROM
            (SELECT min(rowid) AS first, store, location, rule, class, digest, view, abs, count(*) AS n FROM row
             GROUP BY location, rule, view, digest, ledger)
        GROUP BY location, rule, view, digest""")


def git_l3(repo, since, det, fake, found):
    """Findings in commits reachable from remote-tracking refs, newer than `since`: they reached the remote. git's output
    is read as it comes, a long line in windows, and each finding goes to found(entry). -> False when git could not read
    the repository: what it gave until then is not to be used."""
    try:
        p = subprocess.Popen(["git", "-C", repo, "log", "--remotes", "-p", "--no-color", "--no-ext-diff", "--since=" + since,
                              "--format=commit %H"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except OSError:
        return False
    timer = threading.Timer(GIT_SECONDS, p.kill)
    timer.start()
    commit, path = "-", "-"

    def hit(rule, value):
        if rule.startswith("d2-") and not (fake and fake in value):
            found({"repo": safeout.safe_path(repo), "commit": commit, "path": safeout.safe_path(path), "rule": rule})

    try:
        while True:
            line = p.stdout.readline(scan.TEXT_BLOCK)
            if not line:
                break
            added = line.startswith(b"+") and not line.startswith(b"+++")
            if len(line) >= scan.TEXT_BLOCK and not line.endswith(b"\n"):  # a long line: never held whole
                rest = scan._rest_of_line(p.stdout, line)
                next(rest)  # `line` itself
                if added:
                    for rule, value, _ in scan.window_findings(itertools.chain([line[1:]], rest), det):
                        hit(rule, value)
                for _ in rest:
                    pass
            elif added:
                text = line[1:].rstrip(b"\r\n").decode("utf-8", "replace")
                for s in detect.detect(text, det):
                    hit(s["rule"], text[s["start"]:s["end"]])
            elif line.startswith(b"commit "):
                commit = line[7:19].decode("ascii", "replace")
            elif line.startswith(b"+++ b/"):
                path = line[6:].rstrip(b"\r\n").decode("utf-8", "replace")
    finally:
        timer.cancel()
        p.stdout.close()
        p.wait()
    return p.returncode == 0


def write_text(path, text, mode=0o600):
    if not safeout._clean(text):
        raise safeout.Unsafe("an output of the plumber holds a secret shape")
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def say_not_complete(path, date, when, reasons):
    """Write into the day's report that a night did not complete. A report the day already has is kept above it."""
    try:
        with open(path, encoding="utf-8") as f:
            old = f.read().rstrip("\n")
    except FileNotFoundError:
        old = "# Plumber report %s" % date
    write_text(path, "\n".join([old, "", "## NOT COMPLETE (run of %s)" % when, ""] + ["- " + r for r in reasons]) + "\n")


def write_json_list(path, head, entries, mode=0o600):
    """write_text of json.dumps({**head, "entries": [...]}, indent=1), the entries written as they come."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            def put(text):
                if not safeout._clean(text):
                    raise safeout.Unsafe("an output of the plumber holds a secret shape")
                f.write(text)

            put("{\n" + "".join(" %s: %s,\n" % (json.dumps(k), json.dumps(v)) for k, v in head.items()) + ' "entries": [')
            sep, block = "\n", []
            for e in entries:
                block.append(sep + textwrap.indent(json.dumps(e, indent=1), "  "))
                sep = ",\n"
                if len(block) >= 500:  # checked a block of whole entries at a time
                    put("".join(block))
                    block = []
            put("".join(block) + ("\n ]" if sep != "\n" else "]") + "\n}\n")
    except safeout.Unsafe:
        os.remove(tmp)  # nothing of it is kept
        raise
    os.replace(tmp, path)


def add(counter, key, n=1):
    counter[key] = counter.get(key, 0) + n


def ranked(counter):
    return dict(sorted(counter.items(), key=lambda kv: (-kv[1], kv[0])))


def table(title, mapping, limit=30):
    lines = ["### %s" % title, ""]
    if not mapping:
        return lines + ["(none)", ""]
    lines += ["| item | count |", "|---|---|"]
    for k, v in list(mapping.items())[:limit]:
        lines.append("| %s | %d |" % (k.replace("|", "/"), v))
    if len(mapping) > limit:
        lines.append("| (%d more) | |" % (len(mapping) - limit))
    return lines + [""]


def db_row(hunt, which):
    d = hunt.get("db") or {}
    if which == "parts":
        return "%d / %d" % (d.get("incremental", 0), d.get("read", 0) - d.get("incremental", 0))
    if which == "rotation":
        days = d.get("oldest_rotation_days", 0)
        limit = 2 * scan.SWEEP_PARTS
        warn = " (TOO OLD: a rotation should end within %d nights; old rows are not being re-read)" % limit if days > limit else ""
        return "%d s; oldest rotation under way: %d days%s" % (d.get("sweep_seconds", 0), days, warn)
    return "%d / %d / %d" % (d.get("rows_new", 0), d.get("rows_swept", 0), d.get("rows_whole", 0))


def requests_row(cfg):
    """How far requests_scan.py is, for the report: call numbers only."""
    try:
        with open(os.path.join(cfg["state_dir"], "requests-state.json"), encoding="utf-8") as f:
            st = json.load(f)
        return "%d, up to %d; damaged: %d; NOT read, layout unknown: %d" % (
            st["hi"], st["lo"], st["unreadable"], sum(b - a + 1 for a, b in st.get("not_read") or []))
    except (OSError, ValueError, KeyError, TypeError):
        return "NEVER READ"


def full_row(cfg, now):
    """Where the full search is, for the nightly report: dates and counts only."""
    try:
        with open(os.path.join(cfg["state_dir"], "plumber-full.json"), encoding="utf-8") as f:
            m = json.load(f)
    except (OSError, ValueError):
        return "NEVER RUN: old rows and rows changed in place are not being read |"
    day = lambda t: time.strftime("%Y-%m-%d", time.localtime(t)) if t else "-"  # noqa: E731
    state = "finished %s" % day(m["done_at"]) if m.get("done_at") else "under way, %d slices" % m.get("slices", 0)
    state += ", %d not readable in the last slice (%d of them databases)" % (m["errors"], m.get("dbs_failed", 0)) if m.get("errors") else ""
    warn = " (OVERDUE: no finished cycle for more than %d days)" % (3 * FULL_EVERY_DAYS) \
        if now - (m.get("done_at") or m.get("started") or now) > 3 * FULL_EVERY_DAYS * 86400 else ""
    return "cycle started %s, %s%s |" % (day(m.get("started")), state, warn)


def _report_finished(text):
    """A night that counts: it ran to its end AND caught every planted test key (a missed canary is not a clean night)."""
    return "## NOT COMPLETE" not in text and "Kill switch is on" not in text and "## CANARY MISSED" not in text


def nights_section(cfg, date, tonight_finished, tonight_seconds, tonight_bytes, now, days=None):
    """What is needed to judge how often the search should run (IT area, 2026-12-25): finished nights in a row, minutes and
    GB per night, and real finds against false alarms from the triage file. Dates, counts and rule ids only."""
    days = days or STREAK_GOAL
    rdir = os.path.join(cfg["state_dir"], "reports")
    nights = []
    d0 = datetime.date.fromisoformat(date)
    for i in range(1, 60):
        d = (d0 - datetime.timedelta(days=i)).isoformat()
        try:
            with open(os.path.join(rdir, "plumber-report-%s.md" % d), encoding="utf-8") as f:
                text = f.read()
        except OSError:
            nights.append((d, False, None, None))
            continue
        m = re.search(r"\| plumber seconds \| (\d+) \|", text)
        gb = None
        for jp in glob.glob(os.path.join(cfg["state_dir"], "plumber", d, "report-*.json")):
            try:
                with open(jp, encoding="utf-8") as f:
                    gb = (gb or 0) + json.load(f)["summary"].get("bytes_read", 0) / 1e9
            except (OSError, ValueError, KeyError):
                pass
        nights.append((d, _report_finished(text), int(m.group(1)) if m else None, gb))
    streak = 0
    if tonight_finished:
        streak = 1
        for _, ok, _, _ in nights:
            if not ok:
                break
            streak += 1
    real, false, real_rows = 0, 0, []
    real_dates = set()
    triage_ok = True
    first_day = (d0 - datetime.timedelta(days=days - 1)).isoformat()
    try:
        with open(os.path.join(cfg["state_dir"], "triage.tsv"), encoding="utf-8") as f:
            for line in f:
                p = line.rstrip("\n").split("\t")
                if len(p) < 5 or not first_day <= p[0] <= date:
                    continue
                if p[3] == "real":
                    real += 1
                    real_dates.add(p[0])
                    real_rows.append("- %s %s: %s" % (safeout.ident(p[0]), safeout.ident(p[2]), re.sub(r"[^\w .,:;()/'-]", "", p[4])[:120]))
                elif p[3] == "false":
                    false += 1
    except FileNotFoundError:
        pass  # the file is created on the first judgement
    except (OSError, UnicodeError):
        triage_ok = False
        real_rows.clear()
    # The full and requests searches can be judged after the night was reported. Use the
    # discovery date from triage, even for an earlier night, without rewriting old reports.
    clean = 0
    for i in range(min(streak, days)):
        if (d0 - datetime.timedelta(days=i)).isoformat() in real_dates:
            break
        clean += 1
    md = ["## Nights and finds (to judge how often this search runs)", "",
          "A finished night means the nightly search completed without missing a planted test key. "
          "A clean night also requires zero confirmed real findings for that date.", "",
          "The nightly, full and request searches all count. A confirmed real finding breaks only the clean streak "
          "on the discovery date recorded in triage, even for a known credential. False alarms do not break either streak. "
          "After a later review, the next report recalculates the last %d days. Earlier reports stay unchanged." % days, "",
          "| what | count |", "|---|---|",
          "| finished nights in a row, tonight included | %d |" % streak,
          "| real secrets found in the last %d days / false alarms (judged in triage.tsv) | %s |" %
          (days, "%d / %d" % (real, false) if triage_ok else "unknown (triage unreadable)"),
          "| consecutive finished nights without a confirmed real find (up to %d, all searches) | %s |" %
          (days, clean if triage_ok else "unknown"),
          "| proposal on the table | After %d consecutive clean nights, the owner decides whether to search less often. |" % STREAK_GOAL,
          "", "| night | finished | minutes | GB read |", "|---|---|---|---|",
          "| %s (tonight) | %s | %d | %.2f |" % (date, "yes" if tonight_finished else "NO", tonight_seconds // 60, tonight_bytes / 1e9)]
    for d, ok, sec, gb in nights[:days - 1]:
        md.append("| %s | %s | %s | %s |" % (d, "yes" if ok else ("NO" if sec is not None else "NO (no report)"),
                                             sec // 60 if sec is not None else "-", "%.2f" % gb if gb is not None else "-"))
    md += [""]
    if real_rows:
        md += ["### Real finds, and how each got there", ""] + real_rows + [""]
    return md


# 2026-12-25: the scrubber's pass ran first with 4 h and took 53 to 80 min of the 6 h window on 23 and 25 Dec, before the
# hunt had read anything. Now 30 min before the hunt; what is left of its backlog gets the time after the report.
SCRUBBER_SECONDS = 30 * 60
NIGHT_SECONDS = int(5.5 * 3600)  # keeper-plumber.service stops the night at 6 h (TimeoutStartSec)
# 2026-12-25: the hunt stops by itself this long after the night began, so the report, the git history (up to 30 min a
# repository) and the canaries still run before the unit's 6 h kill; the next night starts where it stopped.
HUNT_END_SECONDS = int(4.75 * 3600)
FULL_EVERY_DAYS = 7  # the full search (plumber.py full) starts a new cycle this long after the last one began
FULL_SLICE_SECONDS = int(2.5 * 3600)
FULL_STOP_AT = (1, 30)  # local time: a slice never runs into the nightly pass at 02:15
SCRUBBER_LOCK_WAIT = 600  # a timer pass lasts about 50 s; ten minutes is many of them, far less than the night
STREAK_GOAL = 14  # the IT area's proposal (2026-12-25): this many finished nights in a row, no real find, before the owner
                  # decides whether the nightly search may run less often. The frequency is his decision, not this file's


class Plumber:
    def __init__(self, cfg, clock=time.time, scrubber_seconds=SCRUBBER_SECONDS, identity=None, night_seconds=NIGHT_SECONDS,
                 hunt_seconds=HUNT_END_SECONDS):
        self.cfg = cfg
        self.hunt_seconds = hunt_seconds
        self.clock = clock
        self.scrubber_seconds = scrubber_seconds
        self.scrubber_lock_wait = SCRUBBER_LOCK_WAIT
        self.night_seconds = night_seconds
        self.identity = identity  # tests and drills only
        self._adopter = None
        self._det = detect.load_detectors()
        self.counts = {}
        self.replant = None  # turn 29: what canary.replant() did tonight
        self.canaries_live = None  # turn 29: canaries tonight's check examined
        self.state_path = os.path.join(cfg["state_dir"], "plumber-state.json")
        self.state = {"last_run": None, "tickets_seen": {}}
        if os.path.exists(self.state_path):
            with open(self.state_path, encoding="utf-8") as f:
                self.state.update(json.load(f))

    def adopt_l2(self, path, rule):
        """Plan 4.8 L2 (master decision 5, turn 05 review): adopt a COPY of each distinct value of this rule in the file;
        the file is never edited. -> handle ids, or None when nothing could be adopted (no keeper yet, unreadable file).
        The values live in memory only; the ticket keeps the handles."""
        if not os.path.exists(self.cfg["recipients"]):
            self.counts["l2_not_adopted_no_keeper"] = self.counts.get("l2_not_adopted_no_keeper", 0) + 1
            return None
        try:
            if os.path.getsize(path) > 5 * 1024 * 1024:
                return None
            with open(path, encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            return None
        if self._adopter is None:
            self._adopter = adopt.Adopter(self.cfg["spool"], self.cfg["recipients"], identity=self.identity, keeper_socket=self.cfg.get("keeper_socket"))
        fake = self.cfg.get("fake_marker") or ""
        values = []
        for sp in detect.detect(text, self._det):
            v = text[sp["start"]:sp["end"]]
            if sp["rule"] == rule and v not in values and not (fake and fake in v):
                values.append(v)
        hids = []
        for v in values:
            try:
                hids.append(self._adopter.adopt(v, rule, "config-code", status="live"))
            except (adopt.AdoptError, safeout.Unsafe, OSError):
                self.counts["l2_adopt_failed"] = self.counts.get("l2_adopt_failed", 0) + 1
        self.counts["l2_values_adopted"] = self.counts.get("l2_values_adopted", 0) + len(hids)
        return hids

    def canary_alarm(self, n, report_path):
        """One plain line to the alarm chat (KEEPER_ALARM_CHAT, the 10:15 alarm's chat) the night a canary is missed."""
        chat = os.environ.get("KEEPER_ALARM_CHAT")
        line = ("⚠️ Secret scan tonight: %d planted test key%s (canaries) were NOT caught; this night does not count as clean. "
                "Report: `%s`" % (n, "" if n == 1 else "s", safeout.safe_path(report_path)))
        sent = bool(chat) and plumber_alarm.send(chat, line)
        sys.stdout.write("canary alarm %s\n" % ("sent" if sent else "NOT SENT (no KEEPER_ALARM_CHAT)" if not chat else "NOT SENT"))
        return sent

    def scrubber_pass(self, full, seconds=None, hard_stop=None):
        """L1, the scrubber's own pass with the night's time budget, in a child process: the memory of its whole state
        goes back to the system before the hunt starts. -> {status, seconds, counts, due, backlog_files}. A child that dies (an error, or a
        kill: the kernel's out-of-memory kill is a SIGKILL) gives status "died" and `how`, in words for the report."""
        scfg = dict(self.cfg, max_seconds=seconds or self.scrubber_seconds)
        sys.stdout.flush()
        sys.stderr.flush()
        read_end, write_end = os.pipe()
        t0 = time.monotonic()
        pid = os.fork()
        if pid == 0:
            code = 1
            try:
                os.close(read_end)
                # the 2-minute timer's own pass may hold the lock at 02:15 (26 Dec: busy, 0 s, nothing read): wait it out
                res = scrubberd.Scrubber(scfg, clock=self.clock, identity=self.identity).run_pass(full=full, wait=self.scrubber_lock_wait)
                with os.fdopen(write_end, "w") as f:
                    json.dump({k: res[k] for k in ("status", "seconds", "counts", "due", "backlog_files") if k in res}, f)
                code = 0
            except BaseException as e:  # noqa: BLE001 - only the class goes out, as in main()
                sys.stderr.write("STOPPED in the scrubber's pass: %s\n" % e.__class__.__name__)
                try:
                    os.write(write_end, json.dumps({"error": e.__class__.__name__}).encode())
                except OSError:  # the pipe was already written and closed
                    pass
            finally:
                try:
                    sys.stdout.flush()
                    sys.stderr.flush()
                finally:
                    os._exit(code)
        os.close(write_end)
        timers = []
        if hard_stop:  # the scrubber checks its deadline between items; one long item must not run into the unit's 6 h kill
            def stop(sig):
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
            timers = [threading.Timer(hard_stop, stop, (signal.SIGTERM,)), threading.Timer(hard_stop + 60, stop, (signal.SIGKILL,))]
            for t in timers:
                t.daemon = True
                t.start()
        try:
            with os.fdopen(read_end) as f:
                out = f.read()
            code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
        finally:
            for t in timers:
                t.cancel()
        if code == 0 and out:
            return json.loads(out)
        if code < 0:
            how = "killed by signal %d (%s)" % (-code, {x.value: x.name for x in signal.Signals}.get(-code, "unnamed"))
        else:
            try:
                error = safeout.ident(json.loads(out)["error"])
            except (ValueError, KeyError, TypeError):
                error = "no result"
            how = "exit code %d (%s)" % (code, error)
        return {"status": "died", "how": how, "seconds": int(time.monotonic() - t0), "counts": {}}

    def run(self, full=False, since=None):
        cfg = self.cfg
        now = self.clock()
        t0 = time.monotonic()
        wall0 = time.time()
        date = time.strftime("%Y-%m-%d", time.gmtime(now))
        last = self.state.get("last_run")
        if os.path.exists(cfg["kill_switch"]):
            write_text(os.path.join(cfg["state_dir"], "reports", "plumber-report-%s.md" % date),
                       "# Plumber report %s\n\nKill switch is on: nothing was read or changed.\n" % date)
            return 0

        # 0. canaries (turn 29): a new set when none is live or the newest is a night old
        self.replant = canary.replant(cfg, now)

        # 1. L1: the scrubber's path, with the night's time budget instead of 45 s
        res = self.scrubber_pass(full)
        died = []  # why the night is not complete; the hunt and the report run all the same
        if res.get("how"):
            died.append("The scrubber's pass died: %s. The stores may still hold values it would have redacted." % res["how"])
        elif res.get("status") == "killed":  # the stop switch came on while the pass waited for its lock
            died.append("The scrubber's pass did not run: the stop switch came on before it started.")
        elif res.get("status") == "busy":
            died.append("The scrubber's pass did not run: another scrubber pass held its lock for %d min. Tonight's database rows "
                        "were not reported by it and nothing was redacted by it." % (self.scrubber_lock_wait // 60))

        # 2. the hunt: scan.py over the stores and the config/code roots (its own change tracking)
        out_dir = os.path.join(cfg["state_dir"], "plumber", date)
        os.makedirs(out_dir, mode=0o700, exist_ok=True)
        roots = [r for r in cfg["roots"] + cfg["config_roots"] if os.path.exists(r) and not keeperconf.excluded(cfg, r)]
        argv = ["--out", out_dir, "--state", os.path.join(cfg["state_dir"], "plumber-scan-state.sqlite"), "--raw-limit-mb", "2048", "--no-precount",
                "--no-rotation", "--deadline", str(wall0 + self.hunt_seconds)]
        for r in roots:
            argv += ["--root", r]
        if self.state.get("hunt_resume_root") in roots:
            argv += ["--resume-root", self.state["hunt_resume_root"]]
        if full:
            argv.append("--full")
        if cfg.get("fake_marker"):
            argv += ["--fake-marker", cfg["fake_marker"]]
        hunt = {}
        with open(os.devnull, "w") as devnull:
            saved = sys.stdout
            sys.stdout = devnull
            try:
                scan_rc = scan.main(argv, hunt, copy_group=copy_group(cfg))
            finally:
                sys.stdout = saved
        rdir = os.path.join(cfg["state_dir"], "reports")
        report_path = os.path.join(rdir, "plumber-report-%s.md" % date)
        cut = hunt.get("cut_root") if hunt.get("deadline_hit") and scan_rc == 0 else None
        if cut:  # its own time limit: the report still runs and names what was not read; the next night starts at `cut`
            names = [scan.tilde(r) for r in [cut] + list(hunt.get("not_reached") or [])]
            moved = bool(hunt.get("cut_db") and hunt["cut_db"] == self.state.get("hunt_cut_db"))
            died.append("The hunt reached its time limit (%d min) and stopped in %s. Not read tonight: the new and changed files "
                        "of %s.%s What was read is recorded."
                        % (self.hunt_seconds // 60, names[0], ", ".join(names), "" if moved else " The next night starts there."))
            # the same database cut two nights running: start at the next root, so the other roots keep moving (it stays
            # named here every night; the full search reads it in slices)
            if moved:
                # the next root in walk order, wrapping round: right whatever root tonight started at
                nxt = roots[(roots.index(cut) + 1) % len(roots)] if cut in roots else cut
                if nxt != cut or cut not in roots:
                    died.append("The database %s was cut by the time limit two nights running; the next night starts at %s "
                                "and reaches it at the end of its walk." % (safeout.safe_path(hunt["cut_db"]), scan.tilde(nxt)))
                else:
                    died.append("The database %s was cut by the time limit two nights running, in the only root."
                                % safeout.safe_path(hunt["cut_db"]))
                cut = nxt
            self.state["hunt_cut_db"] = hunt.get("cut_db")
            self.state["hunt_resume_root"] = cut
            write_text(self.state_path, json.dumps(self.state, indent=1) + "\n")  # kept even if the night's tail overruns
        elif hunt.get("interrupted") or scan_rc != 0:  # told to stop, or stopped by an unsafe output line
            why = ("The hunt was told to stop before the end." if hunt.get("interrupted") else
                   "The hunt stopped before the end: a line that is not on the whitelist reached its output (scan exit %d)." % scan_rc)
            if hunt.get("cut_root"):  # the next night starts where this one was stopped
                self.state["hunt_resume_root"] = hunt["cut_root"]
                write_text(self.state_path, json.dumps(self.state, indent=1) + "\n")
            say_not_complete(report_path, date, utc_iso(now), died + [why + " Nothing else of this night is reported. What "
                             "the hunt found is kept in plumber/%s and the next night reports it." % date])
            return 3
        else:
            self.state.pop("hunt_resume_root", None)
            self.state.pop("hunt_cut_db", None)

        # every output from here on comes from a temporary database on disk, so memory does not grow with findings
        work = sqlite3.connect("", isolation_level=None)
        ledgers = ledgers_to_report(cfg["state_dir"], out_dir)
        load_ledgers(work, ledgers, lambda path: not keeperconf.excluded(cfg, path))

        def under(path, tops):
            return any(path == t or path.startswith(t.rstrip("/") + "/") for t in tops)

        # in a store: D2 is L1 (the scrubber's), unless scan.py sorted the file as config that a program reads (L2)
        l1_n, l1_by_store, l4_n, l4_by_store, l4_by_rule = 0, {}, 0, {}, {}
        work.execute("CREATE TABLE l2(tid TEXT PRIMARY KEY, path TEXT, byte INTEGER, rule TEXT)")
        for store, loc, rule, cls, ap, n in work.execute("SELECT store, location, rule, class, abs, n FROM found ORDER BY first"):
            if rule.startswith("d3-"):
                l4_n += n
                add(l4_by_store, store, n)
                add(l4_by_rule, rule, n)
            elif not rule.startswith("d2-"):
                continue
            elif under(ap, cfg["roots"]) and cls != "L2":
                l1_n += n
                add(l1_by_store, store, n)
            else:
                path, _, rest = loc.partition("@")
                byte = int(re.match(r"\d*", rest).group(0) or 0)
                tid = hashlib.sha256(("%s|%s" % (loc.split("#")[0], rule)).encode()).hexdigest()[:12]
                work.execute("INSERT OR IGNORE INTO l2 VALUES (?, ?, ?, ?)", (tid, path, byte, rule))

        # 3. L2 tickets (the file is never edited)
        tdir = os.path.join(cfg["state_dir"], "tickets")
        os.makedirs(tdir, mode=0o700, exist_ok=True)
        for tid, path, byte, rule in work.execute("SELECT tid, path, byte, rule FROM l2 ORDER BY rowid"):
            tp = os.path.join(tdir, tid + ".json")
            old = json.load(open(tp, encoding="utf-8")) if os.path.exists(tp) else {}
            ticket = {"id": tid, "file": path, "line": line_of(path.replace("~", keeperconf.HOME, 1), byte), "rule": rule,
                      "proposed_verb": proposed_verb(path), "opened": old.get("opened", utc_iso(now)), "last_seen": utc_iso(now),
                      "status": "open", "class": "L2"}
            for k in ("adopted", "adopted_at"):
                if k in old:
                    ticket[k] = old[k]
            if "adopted" not in ticket:
                hids = self.adopt_l2(path.replace("~", keeperconf.HOME, 1), rule)
                if hids is not None:
                    ticket["adopted"] = hids
                    ticket["adopted_at"] = utc_iso(now)
            write_text(tp, json.dumps(ticket, indent=1, sort_keys=True) + "\n")
        seen_n = work.execute("SELECT count(*) FROM l2").fetchone()[0]
        if full and not cut:  # only a --full night that read every root: elsewhere absence is no evidence a ticket is fixed
            for tp in glob.glob(os.path.join(tdir, "*.json")):
                t = json.load(open(tp, encoding="utf-8"))
                if t.get("status") == "open" and not work.execute("SELECT 1 FROM l2 WHERE tid = ?", (t["id"],)).fetchone():
                    t["status"] = "gone"
                    t["closed"] = utc_iso(now)
                    write_text(tp, json.dumps(t, indent=1, sort_keys=True) + "\n")
        open_n, old_n, open_by_rule = 0, 0, {}
        for tp in glob.glob(os.path.join(tdir, "*.json")):  # one ticket in memory at a time
            t = json.load(open(tp, encoding="utf-8"))
            if t.get("status") != "open":
                continue
            open_n += 1
            add(open_by_rule, t["rule"])
            if now - datetime.datetime.strptime(t["opened"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp() > 7 * 86400:
                old_n += 1

        # 4. L3: pushed history since the last night
        since = since or (last or utc_iso(now - 2 * 86400))
        det = detect.load_detectors()
        work.execute("CREATE TABLE l3(repo INTEGER, rule TEXT, entry TEXT)")
        l3_errors = 0
        for i, repo in enumerate(cfg["git_repos"]):
            if os.path.isdir(os.path.join(repo, ".git")):
                def keep_l3(e, i=i):
                    work.execute("INSERT INTO l3 VALUES (?, ?, ?)", (i, e["rule"], json.dumps(e)))

                if not git_l3(repo, since, det, cfg.get("fake_marker") or "", keep_l3):
                    l3_errors += 1
                    work.execute("DELETE FROM l3 WHERE repo = ?", (i,))
        l3_by_rule = dict(work.execute("SELECT rule, count(*) FROM l3 GROUP BY rule"))

        # 5. canaries
        cres = canary.check(cfg, clock=self.clock)
        self.canaries_live = cres["live"]

        # 6. what the scrubber redacted since the last night (its ledger)
        red_n, red_by_store, red_by_rule, red_by_writer = 0, {}, {}, {}
        if os.path.exists(cfg["ledger"]):
            with open(cfg["ledger"], encoding="utf-8") as f:
                for line in f:
                    p = line.rstrip("\n").split("\t")
                    if len(p) >= 8 and p[7] == "redacted" and (last is None or p[0] > last):
                        red_n += 1
                        add(red_by_store, p[1])
                        add(red_by_rule, p[4])
                        add(red_by_writer, p[6])

        # 7. outputs
        write_json_list(os.path.join(rdir, "l3-%s.json" % date), {"since": since},
                        (json.loads(e) for (e,) in work.execute("SELECT entry FROM l3 ORDER BY rowid")))
        suspects = work.execute("SELECT location, rule, store, n FROM found WHERE substr(rule, 1, 3) = 'd3-' ORDER BY first")
        write_json_list(os.path.join(rdir, "l4-%s.json" % date), {},
                        ({"location": loc, "rule": rule, "store": store} for loc, rule, store, n in suspects for _ in range(n)))
        try:
            with open(cfg["keeper_liveness"], encoding="utf-8") as f:
                probe = json.load(f)
        except (OSError, ValueError):
            probe = None
        probe_rows = sorted((probe or {}).get("services", {}).items())
        repeat_sources = {w: n for w, n in ranked(red_by_writer).items() if n >= 2 and w != "-"}
        rp = self.replant
        rp_why = " (%s)" % rp["why"] if rp["why"] else ""  # "STATUS (WHY)", or STATUS alone
        if rp["status"] == "planted":
            planted_word = rp["reason"]
        elif rp["status"] == "not_due":
            planted_word = "not due"
        else:
            planted_word = rp["status"] + (": " + rp["why"] if rp["why"] else "")
        md = ["# Plumber report %s" % date, "",
              "Generated %s. Counts only; no value, no digest of a short value. Since: %s." % (utc_iso(now), last or "first run"), ""]
        if died:
            md += ["## NOT COMPLETE", ""] + ["- " + r for r in died] + [""]
        md += ["## Summary", "",
              "| what | count |", "|---|---|",
              "| L1 redacted by the scrubber since the last night | %d |" % red_n,
              "| L1 matches since the last report (all searches, including copies) | %d |" % l1_n,
              "| L2 open tickets (new or still seen tonight: %d) | %d |" % (seen_n, open_n),
              "| L2 tickets open more than 7 days | %d |" % old_n,
              "| L3 pushed findings since %s | %d |" % (since, sum(l3_by_rule.values())),
              "| L4 suspects (masked list) | %d |" % l4_n,
              "| L2 values adopted tonight (copies; files untouched) | %d |" % self.counts.get("l2_values_adopted", 0),
              ("| canaries found | 0 of 0 (no canary was live: nothing was checked) |" if cres["live"] == 0 else
               "| canaries found | %d of %d (%d reported in a count-only store, %d pending, %d missed) |" % (cres["found"], cres["due"], cres.get("counted", 0), cres["pending"], len(cres["missed"]))),
              "| canaries not reported in time (turn 16) | %d |" % len(cres["overdue"]),
              "| canaries planted tonight | %d (%s) |" % (rp["planted"], planted_word),
              "| canaries live at tonight's check | %d |" % cres["live"],
              "| scrubber pass | %s, %s s |" % (res.get("status"), res.get("seconds", 0)),
              "| scrubber files still due / old files awaiting processing | %s / %s |" % (res.get("due", "-"), res.get("backlog_files", "-")),
              "| scan exit | %d |" % scan_rc,
              "| gzip values in databases, skipped by this pass | %d |" % hunt.get("cells_gzip", 0),
              "| databases read: in part (new rows and -wal; old rows are the full search's) / whole | %s |" % db_row(hunt, "parts"),
              "| database rows: new / old re-read in rotation / in databases read whole | %s |" % db_row(hunt, "rows"),
              "| GB read by the hunt | %.2f |" % (hunt.get("bytes_read", 0) / 1e9),
              "| whole files not read: the same content was already read (worktrees, copies) | %d files, %.2f GB |"
              % (hunt.get("copies", {}).get("files", 0), hunt.get("copies", {}).get("bytes", 0) / 1e9),
              "| base64 strings in JSON not read (images and files attached to a chat) | %d, %.2f GB |"
              % (hunt.get("b64", {}).get("runs", 0), hunt.get("b64", {}).get("chars", 0) / 1e9),
              "| full search (old rows, rows changed in place): %s |" % full_row(cfg, self.clock()),
              "| of those, the call ledger's (requests_scan.py): newest call read, old calls still unread | %s |" % requests_row(cfg),
              "| git repositories not readable | %d |" % l3_errors,
              "| plumber seconds | %d |" % int(time.monotonic() - t0),
              "| keeper keys dead (last probe) | %s |" % (sum(1 for _, e in probe_rows if e.get("liveness") == "dead")
                                                         if probe is not None else "no probe file"),
              ""]
        if rp.get("reason") == "stale":
            md += ["The previous canary set was over %d hours old. This triggered the scheduled replacement." %
                   (canary.REPLANT_SECONDS // 3600), ""]
        md += nights_section(cfg, date, not died and not cres["missed"], int(time.monotonic() - t0), hunt.get("bytes_read", 0), self.clock())
        if probe is not None:
            md += ["### Keeper probe (written %s)" % probe.get("written", "?"), "",
                   "| service | key | status | checked |", "|---|---|---|---|"]
            md += ["| %s | %s | %s | %s |" % (str(s).replace("|", "/"), e.get("liveness"), e.get("probe_status"), e.get("checked_at"))
                   for s, e in probe_rows]
            md += [""]
        md += table("L1 redacted, by store", ranked(red_by_store))
        md += table("L1 redacted, by rule", ranked(red_by_rule))
        md += table("L1 redacted, by writer (the same writer twice = a code defect to fix at the source)", ranked(red_by_writer))
        md += table("Repeat leak sources (writer with 2 or more)", repeat_sources)
        md += table("L1 matches, by store", ranked(l1_by_store))
        md += table("L2 tickets open, by rule", ranked(open_by_rule))
        md += table("L3 pushed, by rule", ranked(l3_by_rule))
        md += table("L4 suspects, by store", ranked(l4_by_store))
        md += table("L4 suspects, by rule", ranked(l4_by_rule))
        md += table("Scrubber counters", {k: v for k, v in sorted(res.get("counts", {}).items())}, limit=80)
        if cres["missed"]:
            md += ["## CANARY MISSED (priority one)", ""] + ["- %s %s" % (m["location"], m["rule"]) for m in cres["missed"]] + [""]
        if cres["overdue"]:
            md += ["## CANARY NOT REPORTED IN TIME (priority one)", ""] + ["- %s %s" % (m["location"], m["rule"]) for m in cres["overdue"]] + [""]
        if cres["live"] == 0:
            md += ["## NO LIVE CANARIES (priority one: the canary check proved nothing tonight)", "",
                   "- No canary was live at the check, so a scrubber that had stopped cleaning would read the same as one that works.",
                   "- Replant tonight: %s%s." % (rp["status"], rp_why), ""]
        if rp["status"] in ("refused", "error", "partial"):
            md += ["## CANARY REPLANT FAILED (priority one)", "",
                   "- Replant tonight: %s%s; %d of 10 planted." % (rp["status"], rp_why, rp["planted"]), ""]
        write_text(report_path, "\n".join(md) + "\n")
        self.state["last_run"] = utc_iso(now)
        write_text(self.state_path, json.dumps(self.state, indent=1) + "\n")
        for p in ledgers:  # only now: a night stopped anywhere above is reported again by the next
            open(p + ".reported", "a").close()
        work.close()
        if cres["missed"]:  # priority one: the alarm chat hears it tonight, not at 10:15 (26 Dec: 4 missed, no alarm)
            self.canary_alarm(len(cres["missed"]), report_path)  # after the state is saved: a slow send loses nothing
        left = self.night_seconds - (time.monotonic() - t0) - 600 - self.scrubber_lock_wait
        if res.get("status") in ("incomplete", "busy") and left > 900:  # the scrubber's backlog gets the rest of the night
            res2 = self.scrubber_pass(False, seconds=left, hard_stop=left + 300 + self.scrubber_lock_wait)  # the lock wait comes first  # False: a --full night's round goes on
            with open(report_path, "a", encoding="utf-8") as f:
                f.write("\nScrubber pass after the report: %s, %s s (what it redacted counts in the next report).\n"
                        % (safeout.ident(str(res2.get("status"))), int(res2.get("seconds", 0))))
                f.write("Files still due / old files awaiting processing: %s / %s. Database operational errors: %s.\n" %
                        (res2.get("due", "-"), res2.get("backlog_files", "-"),
                         res2.get("counts", {}).get("errors.databases.OperationalError", 0) if "due" in res2 else "unknown"))
        if died:  # above a missed canary: the keeper takes "missed_canary" for a good night. The report holds both
            return 3
        return 1 if (cres["missed"] or cres["overdue"]) else 0


def send_plumber_heartbeat(cfg, status, seconds, canaries_live=None):
    """Turn 13: tell the keeper the night's run ended (a missed night becomes its `no_plumber` alarm).
    Turn 29: `canaries_live`, the canaries tonight's check examined, goes along only when it is a plain int (an old
    keeper ignores the field). -> sent | not_counted | no_keeper | refused | error. Never raises: a keeper that is
    down must not stop the run."""
    kc = scrubberd.keeper_client
    sock = cfg["keeper_socket"] if cfg else kc.SOCKET
    if not os.path.exists(sock):
        return "no_keeper"
    req = {"op": "plumber_heartbeat", "status": status, "seconds": int(min(max(seconds, 0), 86400))}
    if isinstance(canaries_live, int) and not isinstance(canaries_live, bool):
        req["canaries_live"] = canaries_live
    try:
        out = kc.call(req, sock=sock, timeout=5)
    except kc.KeeperError:
        return "refused"
    except (OSError, ValueError):
        return "error"
    return "sent" if out.get("counted") else "not_counted"


def copy_group(cfg):
    """How the night reports a path (L1 under a store root, L2 under a config root), or None for an excluded path: a file
    may stand for its copies only within its own group, and an excluded one never (review 2026-12-25)."""
    roots = [r.rstrip("/") for r in cfg["roots"]]

    def group(path):
        if keeperconf.excluded(cfg, path):
            return None
        return "store" if any(path == r or path.startswith(r + "/") for r in roots) else "config"
    return group


def full_busy():
    """The nightly pass, the requests scan or a nightly backup is running: the full search waits or stops."""
    for unit in ("keeper-plumber.service", "keeper-requests.service"):
        p = subprocess.run(["systemctl", "--user", "show", unit, "-p", "ActiveState", "--value"], capture_output=True, text=True)
        if p.stdout.strip() in ("active", "activating", "deactivating"):
            return True
    return subprocess.run(["pgrep", "-f", r"^(\S*/)?(ba)?sh \S*nightly-backup\.sh"], capture_output=True).returncode == 0


def rules_digest():
    """The rules file and the matching code: a change to either starts a new full-search cycle."""
    h = hashlib.sha256()
    for p in (detect.DEFAULT_RULES, detect.__file__):
        with open(p, "rb") as f:
            h.update(f.read())
    return h.hexdigest()[:16]


def full_search(cfg, seconds=FULL_SLICE_SECONDS, every_days=FULL_EVERY_DAYS, busy=full_busy, clock=time.time, stop_at=FULL_STOP_AT):
    """The rare full search (IT area, 2026-12-25): every store read again from the start with its own state, so it covers
    what the nightly search no longer does: rows changed in place, old rows, raw database bytes, and old data under a rule
    that was added. One slice per call; a slice stops at its time, at `stop_at` (before the nightly pass) or when another
    night job starts, and the next slice goes on. A new cycle begins `every_days` after the last one began, or at once
    when the rules change. Findings go to plumber/<date>-full/, and the next nightly report counts them.
    -> (exit code, one line of counts)."""
    sd = cfg["state_dir"]
    meta_path = os.path.join(sd, "plumber-full.json")
    state_path = os.path.join(sd, "plumber-full-state.sqlite")
    try:
        with open(meta_path, encoding="utf-8") as f:
            meta = json.load(f)
    except (OSError, ValueError):
        meta = {}
    now, rules = clock(), rules_digest()
    if os.path.exists(cfg["kill_switch"]):
        return 0, "full search: kill switch is on"
    new_rules = bool(meta) and meta.get("rules") != rules
    if meta.get("done_at") and not new_rules and now - meta.get("started", 0) < every_days * 86400:
        return 0, "full search: not due (cycle finished %s)" % time.strftime("%Y-%m-%d", time.localtime(meta["done_at"]))
    if busy():
        return 0, "full search: another night job is running; nothing read"
    lt = time.localtime(now)
    if stop_at and (stop_at[0], stop_at[1]) <= (lt.tm_hour, lt.tm_min) < (stop_at[0] + 1, stop_at[1]):
        return 0, "full search: inside the hour before the nightly pass; nothing read"
    if not meta or meta.get("done_at") or new_rules:
        for p in (state_path, state_path + "-journal"):
            if os.path.exists(p):
                os.remove(p)  # the search's own progress file, never a store
        meta = {"started": now, "rules": rules, "slices": 0, "why": "rules changed" if new_rules else "due"}
        # written now, not only at the slice's end: a slice 1 killed midway left no summary, and the next slice took
        # the missing summary for "no round yet" and deleted the progress file above (IT area, 2026-12-26)
        write_text(meta_path, json.dumps(meta, indent=1) + "\n")
    deadline = now + seconds
    if stop_at:
        lt = time.localtime(now)
        stop = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, stop_at[0], stop_at[1], 0, 0, 0, -1))
        deadline = min(deadline, stop + 86400 if stop <= now else stop)
    out_dir = os.path.join(sd, "plumber", time.strftime("%Y-%m-%d", time.gmtime(now)) + "-full")
    os.makedirs(out_dir, mode=0o700, exist_ok=True)
    roots = [r for r in cfg["roots"] + cfg["config_roots"] if os.path.exists(r) and not keeperconf.excluded(cfg, r)]
    argv = ["--out", out_dir, "--state", state_path, "--raw-limit-mb", "2048", "--no-precount", "--sweep-dbs", "--deadline", str(deadline)]
    for r in roots:
        argv += ["--root", r]
    if meta.get("resume_root") in roots:
        argv += ["--resume-root", meta["resume_root"]]
    if cfg.get("fake_marker"):
        argv += ["--fake-marker", cfg["fake_marker"]]
    hunt = {}
    with open(os.devnull, "w") as devnull:
        saved = sys.stdout
        sys.stdout = devnull
        try:  # `watch`: another night job started, so the scan stops by its deadline road and a sweep keeps its rowid
            rc = scan.main(argv, hunt, copy_group=copy_group(cfg), watch=busy)
        finally:
            sys.stdout = saved
    meta["slices"] = meta.get("slices", 0) + 1
    meta["last_slice"] = now
    meta["bytes_read"] = meta.get("bytes_read", 0) + hunt.get("bytes_read", 0)
    meta["errors"] = hunt.get("errors", 0)  # files and databases that could not be read in this slice
    meta["dbs_failed"] = hunt.get("dbs_failed", 0)
    if rc == 0 and not hunt.get("interrupted") and not hunt.get("unfinished"):
        meta["done_at"] = clock()
        meta.pop("resume_root", None)
    elif hunt.get("cut_root"):
        meta["resume_root"] = hunt["cut_root"]
    write_text(meta_path, json.dumps(meta, indent=1) + "\n")
    return (0 if rc == 0 else 3), "full search: slice %d, %s, %.2f GB read this slice, cycle started %s" % (
        meta["slices"], "cycle finished" if meta.get("done_at") else "stopped, goes on next slice",
        hunt.get("bytes_read", 0) / 1e9, time.strftime("%Y-%m-%d", time.localtime(meta["started"])))


def looks_like_value(text):
    """A long run of key characters with a random-looking piece (mixed case inside a word, capitals with digits, a long
    letters-and-digits piece). Paths and names (lower case, hyphens, a capital first letter) pass."""
    for run in re.findall(r"[A-Za-z0-9+/=_.-]{20,}", text):
        for piece in re.split(r"[/._-]", run):
            upper, lower, digit = re.search(r"[A-Z]", piece[1:]), re.search(r"[a-z]", piece), re.search(r"[0-9]", piece)
            if len(piece) >= 32 or "+" in piece or "=" in piece.rstrip("="):
                return True
            if len(piece) >= 6 and upper and (lower or digit or piece[0].isdigit()):
                return True
            if len(piece) >= 16 and digit and re.search(r"[A-Za-z]", piece):
                return True
        bare = re.sub(r"[-_./]", "", run)  # a hex token, also cut by hyphens (a UUID-shaped API key)
        if len(bare) >= 20 and re.fullmatch(r"[0-9a-fA-F]+", bare) and re.search(r"[0-9]", bare) and re.search(r"[a-fA-F]", bare):
            return True
    return False


def triage_add(cfg, location, rule, verdict, how, date=None):
    """One judged find into triage.tsv (date, location, rule, verdict, how it got there). Never a value."""
    if verdict not in ("real", "false"):
        raise ValueError("verdict")
    if looks_like_value(how) or detect.detect(how, detect.load_detectors()):
        raise ValueError("how: it looks like it holds a value; describe the source in words")
    row = [date or time.strftime("%Y-%m-%d"), safeout.safe_path(location), safeout.ident(rule), verdict, re.sub(r"[^\w .,:;()/'-]", "", how)[:120]]
    os.makedirs(cfg["state_dir"], mode=0o700, exist_ok=True)
    path = os.path.join(cfg["state_dir"], "triage.tsv")
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "w", encoding="utf-8") as f:
        f.write("\t".join(row) + "\n")


def main(argv=None):
    ap = argparse.ArgumentParser(description="Secret Keeper plumber: the nightly hunt, the rare full search, and the triage file.")
    ap.add_argument("cmd", choices=["run", "full", "triage"])
    ap.add_argument("--config")
    ap.add_argument("--full", action="store_true")
    ap.add_argument("--since")
    ap.add_argument("--seconds", type=int, default=FULL_SLICE_SECONDS, help="full: the longest slice")
    ap.add_argument("--location")
    ap.add_argument("--rule")
    ap.add_argument("--verdict", choices=["real", "false"])
    ap.add_argument("--how", default="", help="triage: how the value got there (who wrote it, through what), never the value")
    ap.add_argument("--date", help="triage: discovery date (YYYY-MM-DD, defaults to the local date). Use the original UTC search date for later reviews.")
    a = ap.parse_args(argv)
    if a.cmd == "triage":
        cfg = keeperconf.load(a.config)
        if not (a.location and a.rule and a.verdict):
            ap.error("triage needs --location, --rule and --verdict")
        try:
            triage_add(cfg, a.location, a.rule, a.verdict, a.how, a.date)
        except ValueError as e:
            sys.stderr.write("REFUSED: %s\n" % e)
            return 2
        return 0
    if a.cmd == "full":
        try:
            rc, line = full_search(keeperconf.load(a.config), seconds=a.seconds)
        except (keeperconf.ConfigError, safeout.Unsafe, sqlite3.Error, OSError, ValueError) as e:
            sys.stderr.write("STOPPED: %s\n" % e.__class__.__name__)
            return 3
        sys.stdout.write(line + "\n")
        return rc
    t0, cfg = time.monotonic(), None
    try:
        cfg = keeperconf.load(a.config)
        stopped = os.path.exists(cfg["kill_switch"])
        p = Plumber(cfg)
        rc = p.run(full=a.full, since=a.since)
        sys.stdout.write("plumber exit=%d report=%s\n" % (rc, safeout.safe_path(os.path.join(cfg["state_dir"], "reports"))))
        status = "stopped" if stopped else {0: "complete", 1: "missed_canary"}.get(rc, "failed")
        sys.stdout.write("plumber heartbeat status=%s\n" % send_plumber_heartbeat(cfg, status, time.monotonic() - t0,
                                                                                   p.canaries_live))
        return rc
    except (keeperconf.ConfigError, safeout.Unsafe, sqlite3.Error, OSError, ValueError) as e:
        sys.stderr.write("STOPPED: %s\n" % e.__class__.__name__)
        sys.stderr.write("plumber heartbeat status=%s\n" % send_plumber_heartbeat(cfg, "failed", time.monotonic() - t0))
        return 3


if __name__ == "__main__":
    sys.exit(main())
