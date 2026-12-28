#!/usr/bin/env python3
"""The live scrubber (plan 4.7, unit 2.4): one pass over what changed in every store. Standard library + `age`.

FOR: finding a D2 secret in a transcript, a log, a database or a gzip archive, and, after the same 300 s wait for every
     finding, adopting it (two recipients), checking the spool, and replacing it in place. D3 is never enforced here
     (master decision of 2026-11-28: D3 stays report-only, L4).
DERIVED: 2026-11-28, turn 05. Engine: redact.py (turn 03). Config: keeperconf.py. Run by keeper-scrubber.timer every 60 s.
CHANGE: switches live in ~/.config/keeper/scrubber.json (keeperconf.py), never here. The wait is `wait_seconds`.

Usage
  scrubberd.py pass   [--config FILE] [--full]     one pass; prints counters only; exit 0 (also when killed or busy)
  scrubberd.py backup DB [--config FILE]           full backup of one database through the SQLite backup API, recorded
  scrubberd.py status [--config FILE]              the last pass and the backups, counters and paths only
  scrubberd.py check-lines [--config FILE]         every JSONL file the ledger says was redacted: lines that no longer
                                                   parse (expect 0); exit 1 when any
  scrubberd.py rescan FILE... [--config FILE]      read these files again from their first byte with today's rules (in
                                                   the next passes); prints each path and queued or why not
  scrubberd.py export-json [--config FILE]         write the state database back as the old code's scrubber-state.json
                                                   (only to go back to code older than turn 28)

A pass
  1. Kill switch: if the file `kill_switch` exists, nothing is read and nothing is changed.
  2. One pass at a time (a lock file in the state folder); a second one exits at once.
  3. Find what changed (sweep.py, turn 16): the hot set and the directory check on every pass, then a slice of the
     rotating sweep; skip what keeperconf.excluded() names (credential files, whatsmeow, .git, spool, own files). A
     changed path joins the due queue; the pass reads the queue oldest first (transcripts and logs before archives and
     databases) and stops at its deadline between two lines or two rows. What is left waits for the next pass, which
     goes on from there: no pass starts again from the first root.
  4. Per file, the class switch decides: off / report / enforce. A file is read again only when it changed or still
     holds a finding inside its wait. JSONL and text logs restart at the end of the last clean line.
  5. Every finding waits `wait_seconds` from its first sight; the first sight is kept by LOCATION (file and offset, or
     table, column and rowid), never by value (plan 4.9 rules 3 and 5).
  6. Enforce on a database needs a recorded full backup first. No backup, no redaction: the backup is made in the
     pass (or ahead of time with `backup`).
  7. A gzip archive is rewritten whole and atomically, only when no process holds it open and it has not changed for
     `wait_seconds`. A tar archive is reported, never rewritten.
     The state (turn 28) is a database, state_dir/scrubber-state.db (statedb.py): read and written a page at a time,
     opened only under the pass lock, committed where the JSON file used to be saved.
  8. Ledger lines (time, store, location, handle, rule, class, writer; no value) go to state_dir/ledger.tsv; the pass's
     counters to state_dir/last-pass.json. Its `status` is `complete` only when the due queue is empty, no file is
     set aside, and a sweep round has covered every root; `sweep_age_seconds` says how long ago that round began (every
     file was looked at since), `hot_lag_seconds` how long the oldest change has waited to be read.
 10. A file that ended a pass by killing it (out of memory, the unit's timeout) twice is set aside (`poisoned`), counted
     and named in `status`, and tried again when the code changes: one bad file no longer stops every later pass.
  9. Heartbeat (turn 11): `pass` tells the keeper, over its socket, how it ended (also STOP, busy and a config that does
     not load), the effective mode of each class, hashes of the switches and of the code, and one 12-hex hash per
     `never` pattern, root and enforced database. The keeper (another user) records every loosening: keeper/heartbeat.py.
     No keeper socket: nothing is sent, nothing is printed but `heartbeat status=no_keeper`.
"""
import argparse
import datetime
import fcntl
import gzip
import hashlib
import itertools
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import adopt  # noqa: E402
import canary  # noqa: E402
import detect  # noqa: E402
import keeper_client  # noqa: E402  (adopt put ../keeper on the path)
import keeperconf  # noqa: E402
import redact  # noqa: E402
import safeout  # noqa: E402
import statedb  # noqa: E402
import sweep  # noqa: E402

SQLITE_MAGIC = b"SQLite format 3\x00"
ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
SKIP_DIRS = sweep.SKIP_DIRS
# .json is NOT here: outside a transcript folder a .json file is config a program may read (L2, never edited)
TEXT_SUFFIXES = (".jsonl", ".log", ".txt", ".md", ".ndjson", ".out", ".err")
FIRST_SEEN_KEEP = 2 * 86400
FIRST_SIGHT_OLD = 3600  # turn 20: first seen and unwritten for this long = old content, for the backlog
TIMER_GAP = 60  # keeper-scrubber.timer OnUnitInactiveSec: the wait between two passes (the backlog estimate)
RANK = {"t": 0, "l": 0, "f": 1, "a": 1, "d": 2}  # turn 22: forensics is background, not the hot bound  # the order of the due queue: the bound is promised for transcripts and logs
HEAVY_BYTES = 1 << 20  # a read this big is named in scrubber-current.json first (the poison guard)
DB_SLICE = 60  # seconds of one database read before its findings are written out (memory stays one slice)


def utc_iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sniff(path):
    try:
        with open(path, "rb") as f:
            head = f.read(4096)
    except OSError:
        return "error"
    if head.startswith(SQLITE_MAGIC):
        return "sqlite"
    if head[:2] == b"\x1f\x8b":
        return "gz"
    if head[:4] == ZSTD_MAGIC:
        return "zst"
    if b"\x00" in head:
        return "binary"
    return "text"


def is_forensic_path(path):
    p = path.replace(keeperconf.HOME, "~", 1)
    return "/forensic-sessions/" in p or "/forensic-dumps/" in p


def store_class(path, kind):
    """transcripts | logs | databases | archives | forensics | None (not a store the scrubber changes)."""
    if kind == "sqlite":
        return "databases"
    if kind == "gz":
        return "archives"
    if kind == "zst":
        # 2026-12-24 (forensic-dumps-fill-disk): the gateway packs its dumps with zstd. A packed dump stays under the
        # forensics switch (enforce), not archives (report), so packing never weakens redaction. Other zstd files are
        # left alone, as before.
        return "forensics" if is_forensic_path(path) else None
    if kind != "text":
        return None
    p = path.replace(keeperconf.HOME, "~", 1)
    if is_forensic_path(path):
        return "forensics"  # turn 22: dumps of a chat run, one JSON document each; their own switch (report first)
    if p.endswith((".jsonl", ".ndjson")) or "/sessions/" in p or "/.claude/projects/" in p:
        return "transcripts"
    if "/.openclaw/data/tinker-ui-snapshot." in p and p.endswith(".html"):
        return "logs"  # turn 20: diagnostic snapshots the Tinker page writes of what it shows (held a pasted key)
    if p.endswith(TEXT_SUFFIXES) or ("/logs/" in p and not p.endswith(".json")):
        return "logs"
    return None


def store_name(path):
    p = path.replace(keeperconf.HOME, "~", 1)
    for needle, name in (("/agents/", "sessions"), ("/.claude/projects/", "claude-projects"), ("/forensic-sessions/", "forensic-sessions"), ("/forensic-dumps/", "forensic-dumps"),
                         ("/cc-forensics/", "cc-forensics"), ("/logs/", "logs"), ("/zen-mail/", "zen-mail"), ("/data/", "data"),
                         ("/engram/", "engram"), ("/memory/", "memory")):
        if needle in p:
            return name
    return "other"


def open_by_a_process(path):
    """True when some process holds the file open (read through /proc; a process we cannot see counts as no)."""
    target = os.path.realpath(path)
    try:
        pids = [d for d in os.listdir("/proc") if d.isdigit()]
    except OSError:
        return True
    for pid in pids:
        fd_dir = "/proc/%s/fd" % pid
        try:
            for fd in os.listdir(fd_dir):
                try:
                    if os.readlink(os.path.join(fd_dir, fd)) == target:
                        return True
                except OSError:
                    continue
        except OSError:
            continue
    return False


class Scrubber:
    def __init__(self, cfg, clock=time.time, monotonic=time.monotonic, adopter=None, identity=None, canaries=None):
        self.cfg = cfg
        self.clock = clock
        self.monotonic = monotonic
        self.det = detect.load_detectors()
        self._state = None  # turn 28: statedb.State, opened only under the pass lock (open_state)
        self.counts = {}
        self.ledger_rows = []
        self._adopter = adopter
        self.identity = identity  # tests and drills only; the live scrubber never holds the keeper key
        self.canaries = canaries if canaries is not None else load_canaries(cfg)
        self.now = None
        self.touched = set()
        self.excl = keeperconf.Excluder(cfg)
        self.code = code_hash()
        self.done = set()  # paths read in this pass
        self.sw = None
        self.last_save = None
        self.old_file = False  # turn 17: the file being read is unchanged for longer than the wait (see hold)
        self.cur_store = "-"
        self.backlog_bytes = 0  # bytes of backlog worked in this pass (the estimate to finish)
        self.backlog_secs = 0.0  # turn 18: time the backlog got in this pass (why it did not move)
        self.rewritten = set()  # turn 20: line stores changed in place in this pass (told to the gateway)

    # --------------------------------------------------------------- turn 28: the state is read under the pass lock
    def lock(self, wait=0.0):
        """The one pass lock -> the open lock file, or None when another holds it for longer than `wait` seconds."""
        os.makedirs(self.cfg["state_dir"], mode=0o700, exist_ok=True)
        f = open(os.path.join(self.cfg["state_dir"], "scrubber.lock"), "w")
        end = None
        while True:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return f
            except OSError:
                end = self.monotonic() + wait if end is None else end
                if self.monotonic() >= end:
                    f.close()
                    return None
                time.sleep(1)

    def open_state(self):
        """Call only holding the pass lock. Opens the database (importing the old JSON file the first time), begins a
        transaction and runs the one-time migrations: what is read is what the last writer saved, never a copy read
        before the lock."""
        if self._state is None:
            self._state = statedb.State(self.cfg["state_db"], self.cfg["state_file"])
        self._state.open()
        self._state.begin()
        self.migrate_keys()
        self.migrate_forensics()
        self.repair_tails()
        return self._state

    @property
    def state(self):
        """The state. Outside a pass (scan-big, drills, tests) it is opened under the lock, and a change made then is
        written at once."""
        if self._state is None:
            lock = self.lock(wait=120)
            if lock is None:
                raise BlockingIOError("a pass holds the state")
            try:
                self.open_state().save()
                self._state.end()
            finally:
                lock.close()
        return self._state

    # --------------------------------------------------------------- turn 17: one state entry per path
    def migrate_keys(self):
        """Before turn 17 a file's entry was keyed "<mode>|<path>", so a mode change made every file new: 128k
        transcripts were queued at once (and all entered the hot set). Now one entry per path, and `open_from` = the
        byte offset of the first line that may still hold a finding not redacted (None: nothing known).
        Old entries: the report entry is the scan record; `open_from` comes from the ledger's would_redact rows for that
        location (the first offset below the file's scanned end), or from an enforce entry that stopped in a wait.
        Databases keep their mode-keyed entries (enforce there is opt-in per database)."""
        data = self.state.data
        if data.get("files_keying") == "path":
            return
        groups = {}
        for k, e in (data.get("files") or {}).items():
            mode, sep, path = k.partition("|")
            if sep and mode in ("off", "report", "enforce"):
                groups.setdefault(path, {})[mode] = e
            else:
                groups.setdefault(k, {})["path"] = e
        seed, arch = ledger_seed(self.cfg["ledger"])
        new = {}
        for path, g in groups.items():
            base = dict(g.get("path") or g.get("report") or g.get("enforce") or g.get("off"))
            sp = safeout.safe_path(path)
            cut = base.get("clean_to", base.get("size", 0))
            if sp in arch:
                o = 0
            else:
                o = next((x for x in seed.get(sp, ()) if x < cut), None)
            enf = g.get("enforce")
            if enf and (enf.get("waiting") or enf.get("incomplete")) and "clean_to" in enf:
                o = enf["clean_to"] if o is None else min(o, enf["clean_to"])
            base["open_from"] = o
            base.setdefault("seen", self.clock())  # its state was last read before this run: old from here on
            new[path] = base
        data["files"] = new
        data["files_keying"] = "path"
        if new:
            self.bump("migrated_files", len(new))
            self.bump("migrated_open", sum(1 for e in new.values() if e.get("open_from") is not None))

    def bump(self, k, n=1):
        self.counts[k] = self.counts.get(k, 0) + n

    # --------------------------------------------------------------- the wait
    def hold(self, key):
        """True when this finding may be redacted now. The wait keeps a line that is still being written out of reach;
        a file whose last change is older than the wait has no such line (every byte is at least that old), so its
        findings are due at once (turn 17: report passes never record a first sight, so after a switch the first
        enforce read only waited, and the second read came behind the whole backlog). A finding inside its wait now
        writes a `waiting` ledger row at first sight: it is reported at once, not only when it is redacted."""
        h = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]  # a location, hashed only to keep the state small
        fs = self.state.data["first_seen"]
        fresh = h not in fs
        first = fs.setdefault(h, self.now)
        self.touched.add(h)
        due = self.old_file or self.now - first >= self.cfg["wait_seconds"]
        if fresh and not due:
            where, rule = key.split("|", 1)[0], key.rsplit("|", 1)[1]
            self.ledger_rows.append((utc_iso(self.now), self.cur_store, where, "-", rule, "L1", "-", "waiting"))
            self.bump("waiting_reported")
        return due

    def adopter(self):
        if self._adopter is None:
            self._adopter = adopt.Adopter(self.cfg["spool"], self.cfg["recipients"], identity=self.identity, keeper_socket=self.cfg.get("keeper_socket"))
        return self._adopter

    def mode_for(self, cls, path, count=True):
        mode = self.cfg["classes"].get(cls, "off")
        if cls == "databases" and mode == "enforce" and os.path.abspath(path) not in self.cfg["databases_enforce"]:
            return "report"
        if mode == "enforce" and not os.path.exists(self.cfg["recipients"]):
            if count:
                self.bump("enforce_without_keeper")
            return "report"  # no keeper yet: never change a store, still count
        return mode

    def redactor(self, mode, store, deadline):
        report = mode != "enforce"
        return redact.Redactor(
            None if report else self.adopter(), detectors=self.det, classes=("D2",), store=store,
            allow_structural=self.identity is None, hold=None if report else self.hold, report_only=report,
            canaries=self.canaries, deadline=deadline, raw_check_limit_mb=self.cfg["raw_check_limit_mb"],
            monotonic=self.monotonic, max_line=int(self.cfg["max_line_mb"] * 1024 * 1024),
        )

    def absorb(self, r, cls, mode):
        for k, v in r.stats.items():
            if isinstance(v, int):
                self.bump("%s.%s" % (cls, k), v)
        for k, v in r.deferred.items():
            self.bump("%s.deferred.%s" % (cls, k), v)
        verb = "redacted" if mode == "enforce" else "would_redact"
        for where, hid, rule, writer in r.events:
            self.ledger_rows.append((utc_iso(self.now), r.store, where, adopt.handle_text(hid) if hid else "-", rule, "L1", writer, verb))

    # --------------------------------------------------------------- one pass
    def rescan(self, paths, wait=120):
        """2026-11-29: read the named files again from their first byte, with the rules as they are NOW. A file is read
        again only when it changes or still holds a finding, so after a new rule the values it knows stay in clear in old,
        unchanged content (the Amazon sign-in code pasted into a chat on 2026-11-29). Each named file of an enforced line
        class gets open_from 0 and joins the backlog; the next passes read it there (an old file: due at once; a file
        still being written: after the wait). Taken under the pass lock, waiting up to `wait` seconds for a running pass.
        -> [(path, status)], status: queued | busy | not_a_file | excluded | outside_roots | not_a_line_file |
        not_enforced | not_seen_yet."""
        lock = self.lock(wait=wait)
        if lock is None:
            return [(p, "busy") for p in paths]
        try:
            data = self.open_state().data  # what the last pass saved, read under the lock
            files, index, backlog = data["files"], data["index"], data["backlog"]
            roots = [os.path.realpath(r) for r in self.cfg["roots"]]
            out, now = [], self.clock()
            for p in paths:
                path = os.path.abspath(p)
                real = os.path.realpath(path)
                if not os.path.isfile(path) or os.path.islink(path):
                    out.append((path, "not_a_file"))
                elif self.excl(path):
                    out.append((path, "excluded"))
                elif not any(real == r or real.startswith(r + "/") for r in roots):
                    out.append((path, "outside_roots"))
                else:
                    cls = self.classify(path)
                    if cls not in ("transcripts", "logs", "forensics"):
                        out.append((path, "not_a_line_file"))
                    elif self.mode_for(cls, path, count=False) != "enforce":
                        out.append((path, "not_enforced"))
                    elif path not in files or sweep.CLASS.get((index.get(path) or ["n"])[0]) != cls:
                        out.append((path, "not_seen_yet"))  # the sweep reads a file it has not seen whole anyway
                    else:
                        files[path]["open_from"] = 0
                        backlog[path] = now
                        out.append((path, "queued"))
            self.state.save()
            return out
        finally:
            if self._state is not None:
                self._state.end()
            lock.close()

    def run_pass(self, full=False, wait=0.0):
        """`wait`: seconds to wait for the pass lock (the nightly pass waits out a short timer pass; the timer does not)."""
        cfg = self.cfg
        if os.path.exists(cfg["kill_switch"]):
            return {"status": "killed"}
        lock = self.lock(wait=wait)
        if lock is None:
            return {"status": "busy"}
        if os.path.exists(cfg["kill_switch"]):  # a STOP made while this pass waited for the lock
            lock.close()
            return {"status": "killed"}
        try:
            self.open_state()
            self.now = self.clock()
            start = self.monotonic()
            self.last_save = start
            deadline = start + cfg["max_seconds"]
            reserve = min(cfg["sweep_seconds"], cfg["max_seconds"] / 3.0)
            data = self.state.data
            self.strike_check()
            self.done = set()
            self.sw = sw = sweep.Sweeper(data, cfg, self.classify, self.changed, self.excl, self.clock, self.monotonic, skip=self.done)
            if full:
                sw.start_full()
            all_off = all(m == "off" for m in cfg["classes"].values())  # nothing may be read: not even a head is opened
            self.keeper_watch()  # turn 19: is the keeper up? (down for 6 h on 2026-11-29 and nothing said so)
            # 1. hot set + directory check (bounded: a third of the budget at most)
            if not all_off and not sw.hot_phase(start + cfg["max_seconds"] / 3.0):
                self.bump("hot_phase_cut")
            # turn 19: adoptions made while the keeper was down get its confirmation, in a bounded share
            if not all_off and data.get("keeper_down_since") is None:
                self.confirm_share(min(5.0, cfg["max_seconds"] / 9.0))
            # 2. the queue, oldest first, leaving `reserve` for the sweep; 3. a sweep slice; again while time is left
            round_done = all_off
            while not all_off:
                self.work(deadline if round_done else deadline - reserve)
                if round_done or self.monotonic() > deadline:
                    break
                slice_until = min(deadline, self.monotonic() + reserve)
                round_done = sw.sweep(slice_until)
                if not round_done and self.monotonic() <= slice_until:
                    break  # the sweep stops early only at its deadline; anything else must not spin here
                if not round_done and self.monotonic() > deadline:
                    break
            if data["due"]:
                self.bump("files_still_due", len(data["due"]))
                if self.monotonic() >= deadline:
                    self.bump("stopped_at_deadline")
            data.prune_first_seen(self.now - FIRST_SEEN_KEEP, self.touched)
            self.state.save()
            self.write_ledger()
            self.ledger_rows = []
            return self.summary(start)
        finally:
            if self._state is not None:
                self._state.end()  # what was not saved is dropped, as a pass that dies drops it
            fcntl.flock(lock, fcntl.LOCK_UN)
            lock.close()

    def migrate_forensics(self):
        """Turn 22, once: the index caches a class code per file, and forensic files were coded "t" (transcripts). They
        move to "f" so they follow the forensics switch (report until the owner flips it), not the transcripts one."""
        data = self.state.data
        if data.get("forensics_class"):
            return
        n = data.recode_forensics()
        data["forensics_class"] = True
        if n:
            self.bump("forensics_recoded", n)

    def repair_tails(self):
        """Turn 20, once: before this turn a file whose last line had no newline was recorded as read up to the start
        of that line and NOT waiting, so it was never read again (a forensic session of 2.8 MB, one JSON line, held a
        pasted key). Every line-store entry with unread bytes and nothing pending is marked waiting: read again."""
        data = self.state.data
        if data.get("tails_repaired"):
            return
        n = 0
        idx, files = data["index"], data["files"]
        backlog, old = data["backlog"], time.time() - FIRST_SIGHT_OLD
        for page in data.unread_tails():
            data.prefetch(("index", "files", "backlog"), page)
            for p in page:
                e = files.get(p)
                if (idx.get(p) or ["n"])[0] in ("t", "l", "f") and e.get("clean_to", 0) < e.get("size", 0) \
                        and not e.get("waiting") and not e.get("incomplete"):
                    if e.get("mtime_ns", 0) / 1e9 < old:
                        # turn 21: old content, read in the backlog's share: as waiting entries 39,000 forensic files
                        # went to the due queue in front of new chat content (dry run, hot_lag 169 s)
                        e["open_from"] = min_or_none(e.get("open_from"), e.get("clean_to", 0))
                        backlog[p] = self.clock()
                    else:
                        e["waiting"] = True
                    n += 1
            self.state.release()
        data["tails_repaired"] = True
        if n:
            self.bump("tails_repaired", n)

    def keeper_watch(self):
        """Connect to the keeper's socket. Down: keeper_down_since (UTC) stays set until it answers again."""
        sock = self.cfg.get("keeper_socket")
        data = self.state.data
        if not sock:
            return
        up = False
        try:
            s = socket.socket(socket.AF_UNIX)
            s.settimeout(2)
            s.connect(sock)
            s.close()
            up = True
        except OSError:
            pass
        if up:
            if data.get("keeper_down_since"):
                self.bump("keeper_back")
            data["keeper_down_since"] = None
        elif not data.get("keeper_down_since"):
            data["keeper_down_since"] = utc_iso(self.now)

    def confirm_share(self, seconds):
        if not os.path.exists(self.cfg["recipients"]):
            return
        a = self.adopter()
        if not self.state.data.get("unconfirmed_seeded"):
            hids = seed_unconfirmed(self.cfg["ledger"], a.spool)
            if hids:
                a.mark_unconfirmed(hids, "2026-11-29T00:00:00Z")
            self.state.data["unconfirmed_seeded"] = utc_iso(self.now)
            self.bump("unconfirmed_seeded", len(hids))
        r = a.confirm_unconfirmed(self.monotonic() + seconds, self.monotonic)
        for k in ("confirmed", "refused"):
            if r.get(k):
                self.bump("unconfirmed.%s" % k, r[k])

    def summary(self, start):
        cfg, data = self.cfg, self.state.data
        rep = self.sw.report(self.clock())
        for k, v in self.sw.counts.items():
            if v:
                self.bump("sweep." + k, v)
        poison = data.get("poison") or {}
        try:
            overdue = canary.overdue(cfg, data, self.clock())
            self.state.save()  # the ledger offset the canary count read up to
        except (OSError, ValueError, KeyError, TypeError):
            overdue = None  # a registry that does not read is reported as unknown, never as zero
        live = canary.live_count(cfg)  # turn 29: canaries no check has closed (None = unknown); 0 = nothing to prove recall
        # hot lag: the oldest transcript or log change still unread (what the bound is about); the backlog: any class
        due, now = data["due"], self.clock()
        oldest_line, oldest = data.first_noticed(("t", "l")), data.first_noticed()
        hot_lag = int(now - oldest_line) if oldest_line is not None else 0
        backlog = int(now - oldest) if oldest is not None else 0
        # complete: every root covered by a finished round, no file set aside, nothing noticed still unread
        complete = not due and not poison and rep["sweep_age_seconds"] is not None and not data["backlog"]
        # turn 17: the backlog (old findings to redact after a switch to enforce), with an honest estimate, and when the
        # first redaction of each class happened since its mode last changed (the master's check has a number)
        left = data.backlog_left()
        eta = int(left / self.backlog_bytes * (self.monotonic() - start + TIMER_GAP)) if (left and self.backlog_bytes > 0) else (0 if not left else None)
        # turn 19: adoptions the keeper never confirmed; seconds the keeper's quota has blocked redaction
        a = self._adopter
        unconfirmed = len(a._jload(a.unconfirmed_path)) if a else count_json(os.path.join(cfg["spool"], "unconfirmed.json"))
        unconfirmable = count_json(os.path.join(cfg["spool"], "unconfirmable.json"))
        if a is not None and a.quota_blocked:
            data["quota_blocked_since"] = data.get("quota_blocked_since") or utc_iso(now)
        elif a is not None and a.keeper_seen:
            data["quota_blocked_since"] = None
        qs = data.get("quota_blocked_since")
        quota_blocked = int(now - iso_time(qs)) if qs else 0
        # turn 18: when the old findings did not move, one word for why, and for how many passes in a row
        if not data["backlog"] or self.backlog_bytes > 0:
            why, data["backlog_stall"] = None, 0
        else:
            why = "waiting" if self.backlog_secs > 0 else ("blocked_by_due" if due else "no_time")
            data["backlog_stall"] = data.get("backlog_stall", 0) + 1
        log = data.setdefault("enforce_log", {})
        recipients = os.path.exists(cfg["recipients"])
        for cls, m in cfg["classes"].items():
            eff = "report" if (m == "enforce" and not recipients) else m
            if (log.get(cls) or {}).get("mode") != eff:
                log[cls] = {"mode": eff, "since": utc_iso(now), "first_redaction": None, "redacted": 0}
            n = self.counts.get("%s.secrets_adopted" % cls, 0)
            if n:
                log[cls]["redacted"] += n
                log[cls]["first_redaction"] = log[cls]["first_redaction"] or utc_iso(now)
        # turn 18: the log and the stall count are written after the pass's last save; without this they were lost
        # (the first redaction showed only in the pass that made it)
        self.state.save()
        summary = {"status": "complete" if complete else "incomplete", "time": utc_iso(self.now),
                   "seconds": round(self.monotonic() - start, 2), "counts": self.counts,
                   "sweep_age_seconds": rep["sweep_age_seconds"], "hot_lag_seconds": hot_lag, "backlog_seconds": backlog,
                   "due": rep["due"], "poisoned": len(poison), "canaries_overdue": overdue, "canaries_live": live,
                   "backlog_files": len(data["backlog"]), "backlog_bytes": left, "backlog_eta_seconds": eta,
                   "backlog_bytes_this_pass": self.backlog_bytes, "backlog_seconds_this_pass": round(self.backlog_secs, 2),
                   "backlog_why": why, "backlog_stalled_passes": data.get("backlog_stall", 0),
                   "redacted": sum(v for k, v in self.counts.items() if k.endswith(".secrets_adopted")), "enforce": log,
                   "keeper_down_since": data.get("keeper_down_since"), "unconfirmed": unconfirmed,
                   "too_big": len(data.get("too_big") or {}),
                   "unconfirmable": unconfirmable, "quota_blocked": quota_blocked,
                   "sweep": {k: v for k, v in rep.items() if k not in ("sweep_age_seconds", "hot_lag_seconds", "due", "backlog_files")}}
        write_json(os.path.join(cfg["state_dir"], "last-pass.json"), summary)
        return summary

    # --------------------------------------------------------------- what to read
    def classify(self, path):
        return store_class(path, sniff(path))

    def changed(self, cls, path, st):
        """True when the file must be read: new, grown, rewritten, or still inside a wait or cut by a deadline."""
        mode = self.mode_for(cls, path, count=False)
        if mode == "off":
            return False
        if cls == "databases":
            e = self.state.data["dbs"].get("%s|%s" % (mode, path))
            try:
                return not e or bool(e.get("waiting")) or e.get("sig") != db_signature(path)
            except OSError:
                return False
        e = self.state.data["files"].get(path)  # turn 17: one entry per path, whatever the mode
        if not e and cls != "archives" and time.time() - st.st_mtime > FIRST_SIGHT_OLD:
            # turn 21: in report mode too (the dry run of the new scope had hot_lag 48, 113, 169 s without it)
            # turn 20: a file first seen that nobody has written for an hour is old content: the backlog reads it in
            # its own share. A new root brings thousands at once (forensic-dumps: 55,713 files, 12 GB, 2,353 of them
            # from the last day; 705 page snapshots); in the due queue they would sit in front of new chat content,
            # as the 128,212 transcripts did on 2026-11-29 02:30. Real time on purpose: the file's age is the
            # disk's, not the pass clock's.
            self.state.data["files"][path] = {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "ino": st.st_ino,
                                              "clean_to": 0, "waiting": False, "open_from": 0, "seen": min(self.now, st.st_mtime)}
            return "backlog"
        if not e or e.get("waiting") or e.get("incomplete"):
            return True
        if e["size"] != st.st_size or e["mtime_ns"] != st.st_mtime_ns:
            return True
        if cls != "archives" and e.get("ino") != st.st_ino:
            return True
        if mode == "enforce" and e.get("open_from") is not None:
            return "backlog"  # unchanged, but a finding not redacted yet: background work, never hot
        return False

    def maybe_save(self):
        if self.monotonic() - self.last_save > 15:
            # a pass killed by its unit's timeout keeps what it did: the state is saved every 15 s
            self.state.save()
            self.write_ledger()
            self.ledger_rows = []
            self.last_save = self.monotonic()

    def work(self, until):
        """Read the due queue until the monotonic time `until`: transcripts and logs first, but while databases or
        archives wait they keep a third of the time. In each group, items never worked on come first, then the one
        worked on longest ago, then the oldest change: a file cut by the deadline keeps its first noticed time (the lag
        stays honest) but goes behind the others next pass, so no 10 GB database holds the small ones back (measured on
        the live tree: five databases waited behind a 10.5 GB backup)."""
        data = self.state.data
        data.drop_walks()
        lines = data.due_order(RANK, True)  # turn 28: both lists are taken now, as sorted lists of the database
        rest = data.due_order(RANK, False)
        backlog = data["backlog"]
        # Turn 18: the order of one call, and why.
        #   1. New transcript and log content, up to two thirds of the window: the hot bound is unchanged.
        #   2. The backlog, a GUARANTEED third of what is left, whatever else waits in `due`. Turn 17 gave it only the
        #      time an EMPTY queue left, and on the live Pi the queue never empties (a locked zen.db, two databases that
        #      are always cut by the deadline), so 6,199 old findings got no time at all (03:25-03:34: redacted 0). A
        #      third is the share lane S gave databases next to new lines; on a 45 s pass it is about 10 s.
        #   3. Databases and archives, then new lines cut in step 1, until `until`.
        #   4. The backlog again, with whatever time is still left.
        now = self.monotonic()
        left = self.work_list(lines, now + (until - now) * 2.0 / 3.0)
        if backlog and self.monotonic() < until:
            t = self.monotonic()
            self.work_backlog(self.backlog_order(), t + (until - t) / 3.0)
        self.work_list(rest, until)
        self.work_list(left, until)
        if backlog and self.monotonic() < until:
            self.work_backlog(self.backlog_order(), until)

    def backlog_order(self):
        """Smallest remaining work first: the count goes down fastest and the estimate is made from bytes."""
        return self.state.data.backlog_order()

    def work_backlog(self, order, until):
        backlog, files = self.state.data["backlog"], self.state.data["files"]
        t0 = self.monotonic()
        try:
            self._work_backlog(order, until, backlog, files)
        finally:
            self.backlog_secs += self.monotonic() - t0

    def _work_backlog(self, order, until, backlog, files):
        for path in order:
            if self.monotonic() > until:  # turn 18: never stops because something else is due
                return
            if path in self.done or path not in backlog:
                continue
            self.maybe_save()
            self.state.release()
            code = (self.state.data["index"].get(path) or ["n"])[0]
            cls = sweep.CLASS.get(code)
            e = files.get(path)
            bmode = self.mode_for(cls, path) if cls else "off"  # turn 21: report reads old content here too, counting only
            if cls is None or not e or e.get("open_from") is None or not os.path.isfile(path) or bmode == "off":
                backlog.pop(path, None)
                continue
            before = e.get("open_from") or 0
            try:
                if cls == "archives":
                    done = self.do_archive(path, bmode, False)
                elif cls == "forensics" and sniff(path) == "zst":
                    done = self.do_archive(path, bmode, False, cls)
                else:
                    done = self.do_lines(path, cls, bmode, False, until, backlog=True)
            except (OSError, adopt.AdoptError, safeout.Unsafe, redact.Deferred, ValueError) as ex:
                self.bump("errors.backlog.%s" % ex.__class__.__name__)
                self.done.add(path)
                continue  # tried again next pass; it stays in the backlog, and one bad file does not stop the rest
            after = (files.get(path) or {}).get("open_from")
            self.backlog_bytes += ((files.get(path) or {}).get("size", 0) if after is None else after) - before
            self.done.add(path)
            if after is None:
                backlog.pop(path, None)
                self.bump("backlog_done")
            if not done:
                return

    def work_list(self, order, until):
        """Work through `order` until `until`. -> an iterator of the paths not done (the one cut by the deadline first)."""
        data = self.state.data
        due, idx = data["due"], data["index"]
        poison = data.setdefault("poison", {})
        order = iter(order)
        for path in order:
            if self.monotonic() > until:
                return itertools.chain([path], order)
            self.maybe_save()
            self.state.release()
            ent = due.get(path)
            if ent is None:
                continue
            code = (idx.get(path) or ["n"])[0]
            cls = sweep.CLASS.get(code)
            if path in poison:
                if poison[path].get("code") == self.code:
                    self.bump("skipped_poisoned")
                    del due[path]
                    self.done.add(path)  # not queued again by this pass's sweep
                    continue
                del poison[path]  # the code changed since: one more try
                data.setdefault("strikes", {}).pop(path, None)
            if cls is None or not os.path.isfile(path):
                del due[path]
                continue
            mode = self.mode_for(cls, path)
            if mode == "off":
                del due[path]
                continue
            whole = bool(ent[1])
            packed = cls == "forensics" and sniff(path) == "zst"
            heavy = cls in ("databases", "archives") or packed or self.pending_bytes(path, mode, whole) > HEAVY_BYTES
            if heavy:
                self.mark_current(path)
            try:
                if packed:
                    done = self.do_archive(path, mode, whole, cls)
                elif cls in ("transcripts", "logs", "forensics"):
                    done = self.do_lines(path, cls, mode, whole, until)
                elif cls == "databases":
                    done = self.do_db(path, mode, whole, until)
                else:
                    done = self.do_archive(path, mode, whole)
            except (OSError, sqlite3.Error, adopt.AdoptError, safeout.Unsafe, redact.Deferred, ValueError) as e:
                self.bump("errors.%s.%s" % (cls, e.__class__.__name__))
                if heavy:
                    self.clear_current()
                self.done.add(path)
                # not read: it stays due (the backlog and `incomplete` say so), behind the others next pass
                due[path] = [ent[0], ent[1], self.clock()]
                continue
            if heavy:
                self.clear_current()
            self.done.add(path)
            if not done:
                due[path] = [ent[0], ent[1], self.clock()]  # cut by the deadline: worked on now, behind the others next pass
                return itertools.chain([path], order)
            del due[path]
            data.get("strikes", {}).pop(path, None)
            if whole:
                self.sw.read_whole_done(path)
        return iter(())

    def pending_bytes(self, path, mode, whole):
        e = self.state.data["files"].get(path)
        try:
            size = os.path.getsize(path)
        except OSError:
            return 0
        return size if (whole or not e) else max(0, size - e.get("clean_to", 0))

    # --------------------------------------------------------------- the poison guard
    def current_path(self):
        return os.path.join(self.cfg["state_dir"], "scrubber-current.json")

    def mark_current(self, path):
        write_json(self.current_path(), {"path": path, "since": utc_iso(self.clock())})

    def clear_current(self):
        try:
            os.remove(self.current_path())
        except OSError:
            pass

    def strike_check(self):
        """A pass that died inside a heavy read left its path in scrubber-current.json: one strike. Two strikes set the
        file aside until the code changes (it would otherwise kill every later pass at the same place)."""
        p = self.current_path()
        try:
            with open(p, encoding="utf-8") as f:
                path = json.load(f)["path"]
        except (OSError, ValueError, KeyError, TypeError):
            return
        self.clear_current()
        strikes = self.state.data.setdefault("strikes", {})
        strikes[path] = strikes.get(path, 0) + 1
        self.bump("died_inside_a_read")
        if strikes[path] >= 2:
            self.state.data.setdefault("poison", {})[path] = {"since": utc_iso(self.now), "code": self.code}
            self.bump("poisoned_new")
        self.state.save()  # at once: this pass may die at the same place before its next save

    def do_lines(self, path, cls, mode, full, deadline=None, backlog=False):
        """-> True when read to the end, False when the deadline cut it (the state says where to go on).
        backlog (turn 17): an unchanged file, read from `open_from` (its first finding not redacted) to its end."""
        st = os.stat(path)
        files = self.state.data["files"]
        key = path
        e = files.get(key)
        self.cur_store = store_name(path)
        self.old_file = self.unchanged_since(e, st)
        if cls == "forensics" and mode == "enforce" and self.now - st.st_mtime < self.cfg["forensics_quiet_seconds"]:
            # turn 23: the gateway rewrites this file whole from memory on every dump; leave it until it holds still.
            # Not marked read: a backlog entry stays where it is, a due file is noticed again by the sweep.
            self.bump("forensics.deferred.not_quiet")
            if e and not backlog:
                e["waiting"] = True
            return True
        if backlog:
            return self.backlog_lines(path, cls, st, e, deadline, mode)
        version = redact.file_version(st) if cls == "forensics" else None
        start = 0
        if e and e.get("ino") == st.st_ino and st.st_size >= e.get("clean_to", 0):
            if not full and e["size"] == st.st_size and e["mtime_ns"] == st.st_mtime_ns and not e.get("waiting") and not e.get("incomplete"):
                return True
            if version is not None:
                # A whole-document writer can put old text back anywhere. Only a deadline cut
                # on this unchanged file, in the same kind of pass, may use the saved boundary.
                if e.get("incomplete") and e.get("forensic_resume") == [version, mode, full, self.code]:
                    start = e.get("clean_to", 0)
                    if start:
                        self.bump("forensics.resumed")
            elif not full:
                start = e.get("clean_to", 0)
        # an earlier finding not redacted yet stays recorded (the backlog works it); a new read starts at clean_to, so
        # an append is read at once and never waits behind old content
        keep = (e or {}).get("open_from")
        keep = keep if (keep is not None and keep < start and start > 0) else None
        if start >= st.st_size and not (e or {}).get("waiting"):
            files[key] = {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "ino": st.st_ino, "clean_to": start, "waiting": False,
                          "open_from": keep, "seen": self.seen_for(e, st)}
            return True
        r = self.redactor(mode, self.cur_store, deadline)
        r.redact_jsonl(path, start=start, final=self.old_file, expected=version)
        self.note_too_big(path, r, start)
        self.bump("%s.files_read" % cls)
        self.absorb(r, cls, mode)
        if mode == "enforce" and r.stats.get("lines_changed"):
            self.rewritten.add(path)
        clean_to = r.first_waiting if r.first_waiting is not None else r.scanned_to
        st2 = os.stat(path)
        # turn 20: a last line with no newline is not "clean": the file stays waiting and is read again, as a whole
        # line, once it has been unchanged for longer than the wait
        tail = bool(r.deferred.get("partial_last_line"))
        files[key] = {"size": st2.st_size, "mtime_ns": st2.st_mtime_ns, "ino": st2.st_ino, "clean_to": clean_to,
                      "waiting": r.first_waiting is not None or tail, "open_from": min_or_none(keep, self.open_mark(r, mode)),
                      "seen": self.seen_for(e, st2)}
        if version is not None:
            if version != redact.file_version(st2):
                # Any change during the read invalidates the prefix, including our own writes.
                files[key].update(incomplete=True, clean_to=0)
                self.bump("forensics.restart_after_change")
                return False
            if r.incomplete:
                files[key]["forensic_resume"] = [version, mode, full, self.code]
        if r.incomplete:
            files[key]["incomplete"] = True
            self.bump("%s.cut_by_deadline" % cls)
        return not r.incomplete

    def note_too_big(self, path, r, start):
        """Turn 21: lines this read did not load because they pass max_line_mb, by place only (offset, length). An entry
        goes when a read from at or before its offset finds no such line any more."""
        big = self.state.data.setdefault("too_big", {})
        if r.too_big:
            st = os.stat(path)
            off, length = r.too_big[0]
            big[path] = {"offset": off, "length": length, "lines": len(r.too_big), "size": st.st_size,
                         "mtime_ns": st.st_mtime_ns, "seen": utc_iso(self.now)}
        elif path in big and start <= big[path]["offset"]:
            del big[path]

    def scan_big(self, window=4 * 1024 * 1024, overlap=64 * 1024):
        """Turn 21: a read-only, streaming count of findings in each listed line too big to load. Counts only."""
        out = []
        for path, e in sorted((self.state.data.get("too_big") or {}).items()):
            try:
                with open(path, "rb") as f:
                    n = redact.count_findings_streaming(f, e["offset"], e["length"], self.det, window=window, overlap=overlap)
            except OSError:
                n = None
            out.append({"path": path, "length": e["length"], "findings": n})
        return out

    def unchanged_since(self, e, st):
        """True when the scrubber itself recorded this file in exactly this state (size, mtime, inode) at least the wait
        ago, on its own clock: then no line in it can still be in the making."""
        return bool(e) and e.get("size") == st.st_size and e.get("mtime_ns") == st.st_mtime_ns \
            and e.get("ino", st.st_ino) == st.st_ino and self.now - e.get("seen", self.now) >= self.cfg["wait_seconds"]

    def seen_for(self, e, st):
        """When the file was first recorded in this exact state: kept while it does not change, else now."""
        if e and e.get("size") == st.st_size and e.get("mtime_ns") == st.st_mtime_ns and e.get("ino", st.st_ino) == st.st_ino:
            return e.get("seen", self.now)
        return self.now

    def open_mark(self, r, mode):
        """The first offset this read left holding a finding: in report mode every finding (none is redacted), in
        enforce the first one left plain for a passing reason. None: nothing left."""
        if mode != "enforce":
            offs = [int(w.rsplit("@", 1)[1]) for w, _h, _r, _w in r.events if "@" in w and w.rsplit("@", 1)[1].isdigit()]
            return min(offs) if offs else None
        return r.first_retry

    def backlog_lines(self, path, cls, st, e, deadline, mode="enforce"):
        start = e.get("open_from") or 0
        if start > 0:  # a seeded offset must be a line start (the ledger can name an older copy of the file)
            with open(path, "rb") as f:
                f.seek(start - 1)
                if f.read(1) != b"\n":
                    start = 0
        r = self.redactor(mode, self.cur_store, deadline)
        r.redact_jsonl(path, start=start, final=self.old_file)
        self.note_too_big(path, r, start)
        self.bump("%s.backlog_read" % cls)
        self.absorb(r, cls, mode)
        if r.stats.get("lines_changed"):
            self.rewritten.add(path)
        st2 = os.stat(path)
        ent = dict(e, size=st2.st_size, mtime_ns=st2.st_mtime_ns, ino=st2.st_ino, seen=self.seen_for(e, st2))
        if r.first_waiting is not None:  # the file changed meanwhile: back to the normal path from there
            ent.update(clean_to=min(e.get("clean_to", 0), r.first_waiting), waiting=True)
        if r.incomplete or r.deferred.get("partial_last_line"):  # turn 20: an unread last line keeps it in the backlog
            ent["open_from"] = min_or_none(r.scanned_to, r.first_retry)
        else:
            ent["open_from"] = r.first_retry
        self.state.data["files"][path] = ent
        return not r.incomplete

    def do_db(self, path, mode, full, deadline):
        """-> True when read to the end. A long read goes in slices of DB_SLICE seconds, each slice's findings written
        out before the next: one read of the 7.3 GB LLM ledger no longer keeps hours of findings in memory."""
        dbs = self.state.data["dbs"]
        key = "%s|%s" % (mode, path)
        e = dbs.get(key) or {}
        self.cur_store, self.old_file = store_name(path), False  # turn 17: rows keep the wait
        sig = db_signature(path)
        if not full and e.get("sig") == sig and not e.get("waiting"):
            return True
        if mode == "enforce" and path not in self.state.data["backups"]:
            self.backup(path)
        marks = None if full else dict(e.get("watermarks") or {})
        while True:
            sig = db_signature(path)  # before the read: a write during it shows as a change next pass
            r = self.redactor(mode, store_name(path), min(deadline, self.monotonic() + DB_SLICE))
            r.redact_sqlite(path, watermarks=marks)
            self.bump("databases.read")
            self.absorb(r, "databases", mode)
            marks = dict(marks or {})
            marks.update(r.watermarks)
            waiting = bool(r.deferred.get("waiting")) or r.incomplete
            dbs[key] = {"sig": sig, "watermarks": marks, "waiting": waiting}
            if not r.incomplete or self.monotonic() > deadline:
                break
            self.maybe_save()  # one slice done, time is left: write its findings out, go on
        if mode == "enforce" and not waiting:
            self.seal_backup(path, r)
        return not r.incomplete

    def seal_backup(self, path, r):
        """Master decision 3 of the turn-05 review: once an enforce pass on this database ran to the end with nothing
        left inside its wait AND its fresh-connection integrity check is ok, the plain backup (the rollback until then)
        is encrypted to the recipients and the plain copy removed, so the backup never becomes the new place where the
        values sit in clear. Before that point the plain backup stays. Restore: install/keeper-undo.sh --restore-db."""
        rec = self.state.data["backups"].get(path)
        if not rec or rec.get("sealed"):
            return
        ok = r.stats.get("integrity_ok")
        if ok is None:  # this pass changed nothing, so no post-check ran: one on a fresh connection now
            chk = redact.Redactor(None, detectors=self.det, raw_check_limit_mb=self.cfg["raw_check_limit_mb"])
            con = sqlite3.connect(path, timeout=60, isolation_level=None)
            try:
                chk._post_checks(con, path)
            finally:
                con.close()
            ok = chk.stats.get("integrity_ok")
        if ok != 1:
            self.bump("databases.backup_kept_plain_integrity_not_ok")
            return
        plain = rec["file"]
        sealed = plain + ".age"
        recipients = adopt.read_recipients(self.cfg["recipients"])
        tmp = sealed + ".tmp"
        cmd = [adopt.age_binary()]
        for rcp in recipients:
            cmd += ["-r", rcp]
        old_umask = os.umask(0o077)
        try:
            res = subprocess.run(cmd + ["-o", tmp, plain], capture_output=True)  # age reads the file: no second plain copy
        finally:
            os.umask(old_umask)
        if res.returncode != 0 or not adopt.structural_ok(tmp, recipients):
            if os.path.exists(tmp):
                os.remove(tmp)
            self.bump("databases.backup_seal_failed")
            return
        os.chmod(tmp, 0o600)
        os.replace(tmp, sealed)
        os.remove(plain)
        rec.update(file=sealed, sealed=utc_iso(self.clock()), plain_removed=True, bytes=os.path.getsize(sealed))
        self.state.save()
        self.bump("databases.backups_sealed")

    def do_archive(self, path, mode, full, cls="archives"):
        """A packed file (gzip archive, or since 2026-12-24 a zstd forensic dump: cls "forensics"), rewritten whole."""
        st = os.stat(path)
        files = self.state.data["files"]
        key = path
        e = files.get(key)
        self.cur_store = store_name(path)
        self.old_file = self.unchanged_since(e, st)
        open_from = (e or {}).get("open_from")
        if e and not full and e["size"] == st.st_size and e["mtime_ns"] == st.st_mtime_ns and not e.get("waiting") \
                and not (mode == "enforce" and open_from is not None):
            return True
        if self.clock() - st.st_mtime < self.cfg["wait_seconds"] or open_by_a_process(path):
            self.bump("%s.deferred.still_written" % cls)
            files[key] = {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "waiting": True, "open_from": open_from,
                          "seen": self.seen_for(e, st)}
            return True
        r = self.redactor(mode, store_name(path), None)
        status = redact_archive(r, path, self.cfg["max_archive_mb"])
        self.bump(("%s.packed.%s" if cls != "archives" else "%s.%s") % (cls, status))
        self.absorb(r, cls, mode)
        st2 = os.stat(path)
        left = bool(r.deferred.get("waiting") or r.deferred.get("adopt_failed") or r.deferred.get("verify_failed") or r.deferred.get("keeper_quota"))
        found = bool(r.events) if mode != "enforce" else left
        files[key] = {"size": st2.st_size, "mtime_ns": st2.st_mtime_ns, "waiting": bool(r.deferred.get("waiting")),
                      "open_from": 0 if found else None, "seen": self.seen_for(e, st2)}
        return True

    # --------------------------------------------------------------- backups and ledger
    def backup(self, path):
        """Full copy through the SQLite backup API, checked and recorded. Raises (so no redaction) on any failure."""
        os.makedirs(self.cfg["backups_dir"], mode=0o700, exist_ok=True)
        stamp = time.strftime("%Y%m%dT%H%M%S", time.gmtime(self.clock()))
        name = "%s-%s.sqlite" % (hashlib.sha256(path.encode()).hexdigest()[:12], stamp)
        dest = os.path.join(self.cfg["backups_dir"], name)
        src = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=60)
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
        dst = sqlite3.connect(dest)
        try:
            src.backup(dst, pages=1024, sleep=0.01)
            ok = dst.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        finally:
            dst.close()
            src.close()
        if not ok:
            raise sqlite3.DatabaseError("backup did not pass quick_check")
        self.state.data["backups"][path] = {"file": dest, "time": utc_iso(self.clock()), "bytes": os.path.getsize(dest)}
        self.state.save()
        self.bump("databases.backups_made")
        return dest

    def backup_now(self, path):
        """The `backup` command: under the pass lock, so a running pass cannot lose the record."""
        lock = self.lock(wait=120)
        if lock is None:
            raise BlockingIOError("a pass holds the state")
        try:
            self.open_state()
            self.now = self.clock()
            dest = self.backup(path)
            self.state.save()
            return dest
        finally:
            if self._state is not None:
                self._state.end()
            lock.close()

    def export_json(self):
        """The `export-json` command: the database as the old code's scrubber-state.json. -> a status word."""
        lock = self.lock(wait=120)
        if lock is None:
            return "busy"
        try:
            db, old = self.cfg["state_db"], self.cfg["state_file"]
            if not os.path.exists(db):
                return "no_database"
            if os.path.exists(old):
                # a file written since the import is the old code's own state: never overwrite it
                if not statedb.matches_source(db, old):
                    return "json_written_since"
                shutil.copy2(old, old + ".before-export")
            statedb.export_json(db, old)
            statedb.exported(db, old)
            return "ok"
        finally:
            lock.close()

    def signal_rewrites(self):
        """Turn 20: one line per transcript or log changed in place, for the gateway (transcript-rewrite-watch.ts),
        which drops its parsed rows of that file and tells every open page to replace the rows it shows. A path and a
        time only, never a value. Started over past 1 MB (the watcher reads from the start of a shorter file)."""
        if not self.rewritten:
            return
        p = os.path.join(self.cfg["state_dir"], "rewritten.jsonl")
        try:
            if os.path.getsize(p) > 1_000_000:
                os.remove(p)
        except OSError:
            pass
        text = "".join(json.dumps({"t": utc_iso(self.clock()), "path": x}) + "\n" for x in sorted(self.rewritten))
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(fd, text.encode("utf-8"))
        finally:
            os.close(fd)
        self.bump("rewrites_signalled", len(self.rewritten))
        self.rewritten = set()

    def write_ledger(self):
        self.signal_rewrites()
        if not self.ledger_rows:
            return
        os.makedirs(os.path.dirname(self.cfg["ledger"]), exist_ok=True)
        lines = []
        for t, store, where, handle, rule, cls, writer, verb in self.ledger_rows:
            safeout._location(where)
            safeout._rule(rule)
            lines.append("\t".join([t, safeout.ident(store), where, handle, rule, cls, safeout._writer(writer), verb]))
        text = "\n".join(lines) + "\n"
        if not safeout._clean(text):
            raise safeout.Unsafe("a ledger line holds a secret shape")
        fd = os.open(self.cfg["ledger"], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(fd, text.encode("ascii"))
        finally:
            os.close(fd)


def count_json(p):
    try:
        with open(p, encoding="utf-8") as f:
            return len(json.load(f))
    except (OSError, ValueError, TypeError):
        return 0


def iso_time(text):
    import calendar
    return calendar.timegm(time.strptime(text, "%Y-%m-%dT%H:%M:%SZ"))


def seed_unconfirmed(ledger, spool):
    """Turn 19, once: every handle the ledger shows as `redacted` whose spool file exists. The keeper answers "already"
    (free) for those it confirmed; the others are the adoptions made while it was down (15,187 on 2026-11-29)."""
    out = set()
    try:
        with open(ledger, encoding="utf-8", errors="replace") as f:
            for line in f:
                parts = line.rstrip("\n").split("\t")
                if len(parts) >= 8 and parts[7] == "redacted":
                    m = re.match(r"^\[\[SECRET:([a-z2-7]{8})\]\]$", parts[3])
                    if m and os.path.exists(os.path.join(spool, m.group(1) + ".age")):
                        out.add(m.group(1))
    except OSError:
        pass
    return sorted(out)


def min_or_none(*xs):
    xs = [x for x in xs if x is not None]
    return min(xs) if xs else None


def ledger_seed(ledger):
    """-> ({safe location: sorted offsets of would_redact line rows}, {safe archive locations with a would_redact row}).
    Database rows ("#table.col@rowid") are left out."""
    seed, arch = {}, set()
    try:
        with open(ledger, encoding="utf-8", errors="replace") as f:
            for line in f:
                parts = line.rstrip("\n").split("\t")
                if len(parts) < 8 or parts[7] != "would_redact" or "#" in parts[2]:
                    continue
                where = parts[2]
                if "!" in where:
                    arch.add(where.rsplit("!", 1)[0])
                    continue
                loc, _, off = where.rpartition("@")
                if loc and off.isdigit():
                    seed.setdefault(loc, []).append(int(off))
    except OSError:
        pass
    return {k: sorted(set(v)) for k, v in seed.items()}, arch


def db_signature(path):
    st = os.stat(path)
    wal = path + "-wal"
    wst = os.stat(wal) if os.path.exists(wal) else None
    return [st.st_size, st.st_mtime_ns, wst.st_size if wst else 0, wst.st_mtime_ns if wst else 0]


def zstd_unpack(path, limit):
    """At most limit + 1 bytes of a zstd file (the zstd program: this Python has no zstd module)."""
    with subprocess.Popen(["zstd", "-dcq", "--", path], stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
        data = p.stdout.read(limit + 1)
        if len(data) > limit:
            p.kill()
            p.wait()
            return data
        err = p.stderr.read()
        if p.wait() != 0:
            raise ValueError("zstd -d failed on %s: %s" % (safeout.safe_path(path), err[:200].decode("utf-8", "replace")))
    return data


def zstd_pack(data):
    res = subprocess.run(["zstd", "-3", "-cq"], input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if res.returncode != 0:
        raise ValueError("zstd failed: %s" % res.stderr[:200].decode("utf-8", "replace"))
    return res.stdout


def redact_archive(r, path, max_mb):
    """Rewrite a closed packed file whole (gzip, or zstd since 2026-12-24): unpack, redact line by line, pack in the
    same format, swap in one rename. -> a status word."""
    limit = max_mb * 1024 * 1024
    zst = sniff(path) == "zst"
    if zst:
        data = zstd_unpack(path, limit)
    else:
        with gzip.open(path, "rb") as f:
            data = f.read(limit + 1)
    if len(data) > limit:
        r.defer("archive_too_big")
        return "too_big"
    if len(data) > 262 and data[257:262] == b"ustar":
        r.defer("tar_archive")
        return "tar_reported"
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        r.defer("not_utf8")
        return "not_text"
    sp = safeout.safe_path(path)
    out, changed = [], 0
    for n, line in enumerate(text.split("\n")):
        r.where = "%s!%d" % (sp, n)
        r.writer = "archive"
        try:
            built = r.rebuild_json_line(line) if line.lstrip()[:1] in ("{", "[") else r.rebuild_text_line(line)
        except redact.Deferred as d:
            r.defer(d.reason)
            out.append(line)
            continue
        if built is None:
            out.append(line)
            continue
        out.append(built[0])
        changed += 1
    if not changed:
        return "clean"
    plain = "\n".join(out).encode("utf-8")
    new = zstd_pack(plain) if zst else gzip.compress(plain, mtime=0)
    with open(path, "rb") as f:
        original = f.read()
    obj = r.adopter.adopt_object("archive-" + r.events[-1][1], original)
    first = [e for e in r.events if e[0].startswith(sp + "!")]
    for _, hid, _, _ in first:
        adopt.write_record(r.adopter.records, kind="line", handle=hid, store=r.store, location=sp + "!whole", object=obj,
                           redacted_sha256=hashlib.sha256(new).hexdigest(), file=path)
    tmp = path + ".keeper-tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, os.stat(path).st_mode & 0o777)
    try:
        os.write(fd, new)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)
    r.bump("archive_lines_changed", changed)
    # same step: the index of cc-forensics archives keeps the hash of what the archive holds (turn 06)
    r.bump("archive_index_" + redact.cc_anatomy_update(path, data, "\n".join(out).encode("utf-8")))
    return "rewritten"


# what decides what the scrubber finds and changes: a change here is reported to the keeper as `config_changed code`
CODE_FILES = ("scrubberd.py", "statedb.py", "keeperconf.py", "redact.py", "detect.py", "adopt.py", "safeout.py", "sweep.py", "canary.py",
              os.path.join("..", "rules", "detectors.json"), os.path.join("..", "keeper", "keeper_client.py"))
TRACKED = ("classes", "never", "roots", "databases_enforce")  # sent one by one; the rest of the config goes in one hash


def _h12(text):
    return hashlib.sha256(str(text).encode("utf-8")).hexdigest()[:12]


def code_hash():
    h = hashlib.sha256()
    for name in CODE_FILES:
        try:
            with open(os.path.join(HERE, name), "rb") as f:
                h.update(name.encode() + b"\0" + hashlib.sha256(f.read()).digest())
        except OSError:
            h.update(name.encode() + b"\0missing")
    return h.hexdigest()[:12]


def heartbeat_payload(cfg, res):
    """What the keeper keeps of this pass (keeper/heartbeat.py parses it). Hashes and closed words only: a `never`
    pattern or a root is the agent's own text and could hold a secret shape, so only its hash leaves."""
    status = {"killed": "stopped"}.get(res.get("status"), res.get("status"))
    if cfg is None:
        return {"op": "scrubber_heartbeat", "status": "config_error"}
    canon = lambda o: json.dumps(o, sort_keys=True, separators=(",", ":"), default=str)  # noqa: E731
    recipients = os.path.exists(cfg["recipients"])
    modes = {c: ("report" if m == "enforce" and not recipients else m) for c, m in cfg["classes"].items()}  # as mode_for
    lst = lambda k: sorted({_h12(x) for x in (cfg.get(k) or [])})  # noqa: E731
    # turn 16: what the pass covered. Integers or None (unknown), never text; the keeper's sweep_stale alarm reads them
    cover = {k: res.get(src) for k, src in (("sweep_age", "sweep_age_seconds"), ("hot_lag", "hot_lag_seconds"), ("due", "due"),
                                            ("poisoned", "poisoned"), ("canaries_overdue", "canaries_overdue"),
                                            ("canaries_live", "canaries_live"),
                                            ("backlog_files", "backlog_files"), ("unconfirmed", "unconfirmed"),
                                            ("quota_blocked", "quota_blocked"))}
    return {"op": "scrubber_heartbeat", "status": status, "pass_time": res.get("time"), "seconds": res.get("seconds"), **cover,
            "modes": modes, "recipients": recipients, "stop": os.path.exists(cfg["kill_switch"]),
            "config_default": cfg["path"] == os.path.join(keeperconf.HOME, ".config", "keeper", "scrubber.json"),
            "config_hash": _h12(canon(cfg)), "switches_hash": _h12(canon({k: v for k, v in cfg.items() if k not in TRACKED})),
            "code_hash": code_hash(), "never": lst("never"), "roots": lst("roots"), "dbs": lst("databases_enforce")}


def send_heartbeat(cfg, res):
    """-> sent | not_counted | no_keeper | refused | error. Never raises: a keeper that is down must not stop a pass."""
    sock = cfg["keeper_socket"] if cfg else keeper_client.SOCKET  # no config: the default (or $KEEPER_SOCKET)
    if not os.path.exists(sock):
        return "no_keeper"
    try:
        out = keeper_client.call(heartbeat_payload(cfg, res), sock=sock, timeout=5)
    except keeper_client.KeeperError:
        return "refused"
    except (OSError, ValueError):
        return "error"
    return "sent" if out.get("counted") else "not_counted"


def load_canaries(cfg):
    p = os.path.join(cfg["state_dir"], "canaries.json")
    if not os.path.exists(p):
        return set()
    with open(p, encoding="utf-8") as f:
        return {c["digest"] for c in json.load(f).get("canaries", []) if c.get("digest")}


def write_json(path, obj):
    text = json.dumps(obj, indent=1, sort_keys=True)
    if not safeout._clean(text):
        raise safeout.Unsafe("a summary holds a secret shape")
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text + "\n")
    os.replace(tmp, path)


def check_config(path, out):
    """Turn 22: validate the switches exactly as a pass loads them; start nothing, touch no state. 0 = loads, 1 = not."""
    path = path or keeperconf.config_path()
    try:
        cfg = keeperconf.load(path)
    except (keeperconf.ConfigError, ValueError, TypeError, AttributeError) as ex:
        why = str(ex) if isinstance(ex, keeperconf.ConfigError) and safeout._clean(str(ex)) else "the config does not load"
        out.msg("check_config", status="refused", kind=safeout.ident(why.split(":")[0].replace(" ", "_")))
        sys.stderr.write("check-config: %s\n" % why)
        return 1
    for c in keeperconf.CLASSES:
        out.msg("check_config", name=c, status=cfg["classes"][c])
    out.msg("check_config", status="ok")
    return 0


def set_class(path, cls, mode, out):
    """Turn 22: the one way to change a class switch in scrubber.json. Refuses a bad class or mode with no change (2);
    otherwise backs up the file (scrubber.json.bak-<UTC time>, kept), writes the new one beside it, checks it as a pass
    would, and only then puts it in place (an atomic rename). The next timer pass uses it. A lowered class still raises
    the keeper's class_lowered alarm: this tool does not hide a change, it only makes one that loads."""
    path = path or keeperconf.config_path()
    if cls not in keeperconf.CLASSES or mode not in keeperconf.MODES:
        sys.stderr.write("set-class: CLASS one of %s, MODE one of %s\n" % ("|".join(keeperconf.CLASSES), "|".join(keeperconf.MODES)))
        return 2
    user = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            user = json.load(f)
    user.setdefault("classes", {})[cls] = mode
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    tmp = path + ".new-" + stamp
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(user, f, indent=1)
        f.write("\n")
    try:
        keeperconf.load(tmp)
    except (keeperconf.ConfigError, ValueError, TypeError, AttributeError):
        os.remove(tmp)
        sys.stderr.write("set-class: the new file would not load; nothing changed\n")
        return 1
    if os.path.exists(path):
        shutil.copy2(path, path + ".bak-" + stamp)
    os.replace(tmp, path)
    out.msg("set_class", name=cls, status=mode)
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="Secret Keeper live scrubber: one pass.")
    ap.add_argument("cmd", choices=["pass", "backup", "status", "check-lines", "rescan", "scan-big", "check-config", "set-class",
                                    "export-json"])
    ap.add_argument("db", nargs="?")
    ap.add_argument("more", nargs="*", help="rescan: more files after the first")
    ap.add_argument("--config")
    ap.add_argument("--full", action="store_true", help="read every store whole, ignoring what the state says is clean")
    ap.add_argument("--max-seconds", type=int, help="override max_seconds for this pass (the first pass over all stores)")
    a = ap.parse_args(argv)
    out = safeout.Out(sys.stdout)
    if a.cmd == "check-config":
        return check_config(a.config, out)
    if a.cmd == "set-class":
        if not a.db or len(a.more) != 1:
            sys.stderr.write("set-class needs CLASS MODE\n")
            return 2
        return set_class(a.config, a.db, a.more[0], out)
    try:
        try:
            cfg = keeperconf.load(a.config)
        except (keeperconf.ConfigError, ValueError, TypeError, AttributeError):
            if a.cmd == "pass":
                send_heartbeat(None, {})  # a config that does not load stops every pass: the keeper hears it at once
            raise keeperconf.ConfigError("the config does not load") from None
        if a.max_seconds:
            cfg["max_seconds"] = a.max_seconds
        s = Scrubber(cfg)
        if a.cmd == "pass":
            res = s.run_pass(full=a.full)
            out.msg("pass", status=res["status"])
            out.msg("heartbeat", status=send_heartbeat(cfg, res))
            out.counters("counts", res.get("counts", {}))
            return 0
        if a.cmd == "backup":
            if not a.db:
                sys.stderr.write("backup needs a database path\n")
                return 2
            dest = s.backup_now(os.path.abspath(a.db))
            out.msg("backup", path=safeout.safe_path(dest))
            return 0
        if a.cmd == "export-json":  # turn 28: only to go back to the code before it
            st = s.export_json()
            out.msg("export_json", path=cfg["state_file"], status=st)
            return 0 if st == "ok" else 1
        if a.cmd == "scan-big":  # turn 21: lines too big to load, a count of findings each (read-only)
            res = s.scan_big()
            for x in res:
                out.msg("scan_big", path=safeout.safe_path(x["path"]), size=x["length"],
                        count=-1 if x["findings"] is None else x["findings"])
            out.msg("scan_big", kind="files", count=len(res))
            out.msg("scan_big", kind="files_with_findings", count=sum(1 for x in res if x["findings"]))
            out.msg("scan_big", kind="findings", count=sum(x["findings"] or 0 for x in res))
            return 0
        if a.cmd == "rescan":  # 2026-11-29: old content again, with today's rules
            if not a.db:
                sys.stderr.write("rescan needs one or more file paths\n")
                return 2
            res = s.rescan([a.db] + a.more)
            for path, st in res:
                out.msg("rescan", path=path, status=st)
            out.msg("rescan", count=sum(1 for _, st in res if st == "queued"), kind="queued")
            return 0 if all(st == "queued" for _, st in res) else 1
        if a.cmd == "check-lines":
            files, bad, lines = set(), 0, 0
            if os.path.exists(cfg["ledger"]):
                with open(cfg["ledger"], encoding="utf-8") as f:
                    for row in f:
                        p = row.rstrip("\n").split("\t")
                        if len(p) >= 8 and p[7] == "redacted":
                            path = p[2].split("@")[0].replace("~", keeperconf.HOME, 1)
                            if path.endswith(".jsonl") and os.path.exists(path):
                                files.add(path)
            for path in sorted(files):
                with open(path, "rb") as f:
                    for raw in f:
                        if not raw.strip() or not raw.endswith(b"\n"):
                            continue
                        lines += 1
                        try:
                            json.loads(raw)
                        except ValueError:
                            bad += 1
                            out.msg("not_parsing", path=path)
            out.msg("check_lines", count=len(files), kind="files")
            out.msg("check_lines", count=lines, kind="lines")
            out.msg("check_lines", count=bad, kind="not_parsing")
            return 1 if bad else 0
        lp = os.path.join(cfg["state_dir"], "last-pass.json")
        if os.path.exists(lp):
            with open(lp, encoding="utf-8") as f:
                last = json.load(f)
            out.msg("last_pass", status=last.get("status", "none"), **({"time": last["time"]} if last.get("time") else {}))
            for c in keeperconf.CLASSES:  # turn 22: every switch, report ones too (forensics soaks in report)
                out.msg("class", name=c, status=cfg["classes"][c])
            # turn 16: coverage. sweep age = since the start of the last full round (every file was looked at since)
            age = last.get("sweep_age_seconds")
            out.msg("sweep", **({"seconds": age} if age is not None else {"status": "no_full_round_yet"}))
            out.msg("hot_lag", seconds=int(last.get("hot_lag_seconds") or 0))
            out.msg("backlog", seconds=int(last.get("backlog_seconds") or 0))
            out.msg("due", count=int(last.get("due") or 0))
            out.msg("poisoned", count=int(last.get("poisoned") or 0))
            # turn 17: old findings left to redact after a switch to enforce (never counted as hot), the estimate to
            # finish them, and per enforced class the redactions and the first one since its mode changed
            eta = last.get("backlog_eta_seconds")
            out.msg("old_findings", count=int(last.get("backlog_files") or 0), size=int(last.get("backlog_bytes") or 0),
                    **({"seconds": int(eta)} if eta is not None else {"status": last.get("backlog_why") or "unknown"}))
            if last.get("backlog_stalled_passes"):
                out.msg("old_findings_stalled", count=int(last["backlog_stalled_passes"]), status=last.get("backlog_why") or "unknown")
            for c, e in sorted((last.get("enforce") or {}).items()):
                if e.get("mode") == "enforce":
                    out.msg("enforce", kind=c, count=int(e.get("redacted") or 0),
                            **({"time": e["first_redaction"]} if e.get("first_redaction") else {"status": "none_yet"}))
            # turn 19: the keeper's state as this scrubber sees it
            if last.get("keeper_down_since"):
                out.msg("keeper", status="down", time=last["keeper_down_since"])
            out.msg("unconfirmed", count=int(last.get("unconfirmed") or 0))
            if last.get("unconfirmable"):
                out.msg("unconfirmable", count=int(last["unconfirmable"]))
            if last.get("quota_blocked"):
                out.msg("quota_blocked", seconds=int(last["quota_blocked"]))
            co = last.get("canaries_overdue")
            out.msg("canaries", **({"count": co} if co is not None else {"status": "unknown"}), kind="overdue")
            out.counters("counts", last.get("counts", {}))
        # turn 29: canaries live now, read from the registry (also before any pass); none live = recall is unproven
        n = canary.live_count(cfg)
        out.msg("canaries", **({"count": n} if n is not None else {"status": "unknown"}), kind="live")
        if n == 0:
            out.msg("canaries", status="none_live")
        small = statedb.read_maps(cfg["state_db"], cfg["state_file"], ("poison", "backups"))  # no lock, no import
        for k in sorted(small["poison"]):
            out.msg("poisoned", path=k, time=small["poison"][k]["since"])
        for k in sorted(small["backups"]):
            out.msg("backup", path=k, size=small["backups"][k]["bytes"])
        return 0
    except (keeperconf.ConfigError, adopt.AdoptError, safeout.Unsafe, OSError, sqlite3.Error) as e:
        sys.stderr.write("STOPPED: %s\n" % e.__class__.__name__)
        return 3


if __name__ == "__main__":
    sys.exit(main())
