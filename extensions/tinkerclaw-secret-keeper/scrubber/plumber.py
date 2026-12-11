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


class Plumber:
    def __init__(self, cfg, clock=time.time, scrubber_seconds=4 * 3600, identity=None):
        self.cfg = cfg
        self.clock = clock
        self.scrubber_seconds = scrubber_seconds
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

    def scrubber_pass(self, full):
        """L1, the scrubber's own pass with the night's time budget, in a child process: the memory of its whole state
        goes back to the system before the hunt starts. -> {status, seconds, counts}. A child that dies (an error, or a
        kill: the kernel's out-of-memory kill is a SIGKILL) gives status "died" and `how`, in words for the report."""
        scfg = dict(self.cfg, max_seconds=self.scrubber_seconds)
        sys.stdout.flush()
        sys.stderr.flush()
        read_end, write_end = os.pipe()
        t0 = time.monotonic()
        pid = os.fork()
        if pid == 0:
            code = 1
            try:
                os.close(read_end)
                res = scrubberd.Scrubber(scfg, clock=self.clock, identity=self.identity).run_pass(full=full)
                with os.fdopen(write_end, "w") as f:
                    json.dump({k: res[k] for k in ("status", "seconds", "counts") if k in res}, f)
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
        with os.fdopen(read_end) as f:
            out = f.read()
        code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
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

        # 2. the hunt: scan.py over the stores and the config/code roots (its own change tracking)
        out_dir = os.path.join(cfg["state_dir"], "plumber", date)
        os.makedirs(out_dir, mode=0o700, exist_ok=True)
        roots = [r for r in cfg["roots"] + cfg["config_roots"] if os.path.exists(r) and not keeperconf.excluded(cfg, r)]
        argv = ["--out", out_dir, "--state", os.path.join(cfg["state_dir"], "plumber-scan-state.sqlite"), "--raw-limit-mb", "2048", "--no-precount"]
        for r in roots:
            argv += ["--root", r]
        if full:
            argv.append("--full")
        if cfg.get("fake_marker"):
            argv += ["--fake-marker", cfg["fake_marker"]]
        hunt = {}
        with open(os.devnull, "w") as devnull:
            saved = sys.stdout
            sys.stdout = devnull
            try:
                scan_rc = scan.main(argv, hunt)
            finally:
                sys.stdout = saved
        rdir = os.path.join(cfg["state_dir"], "reports")
        report_path = os.path.join(rdir, "plumber-report-%s.md" % date)
        if hunt.get("interrupted") or scan_rc != 0:  # told to stop, or stopped by an unsafe output line
            why = ("The hunt was told to stop before the end." if hunt.get("interrupted") else
                   "The hunt stopped before the end: a line that is not on the whitelist reached its output (scan exit %d)." % scan_rc)
            say_not_complete(report_path, date, utc_iso(now), died + [why + " Nothing else of this night is reported. What "
                             "the hunt found is kept in plumber/%s and the next night reports it." % date])
            return 3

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
        if full:  # an incremental night re-reads changed files only: there, absence is no evidence a ticket is fixed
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
              "| L1 still found in stores tonight (inside the 300 s wait, in report mode, or deferred) | %d |" % l1_n,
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
              "| scan exit | %d |" % scan_rc,
              "| git repositories not readable | %d |" % l3_errors,
              "| plumber seconds | %d |" % int(time.monotonic() - t0),
              "| keeper keys dead (last probe) | %s |" % (sum(1 for _, e in probe_rows if e.get("liveness") == "dead")
                                                         if probe is not None else "no probe file"),
              ""]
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
        md += table("L1 still found, by store", ranked(l1_by_store))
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


def main(argv=None):
    ap = argparse.ArgumentParser(description="Secret Keeper plumber: the nightly hunt.")
    ap.add_argument("cmd", choices=["run"])
    ap.add_argument("--config")
    ap.add_argument("--full", action="store_true")
    ap.add_argument("--since")
    a = ap.parse_args(argv)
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
