"""Turn 17: switching a class to enforce must not starve new content. Scratch stores only; every secret is FAKE.

The live failure (2026-11-29 02:30): state keyed by "<mode>|<path>", so the switch made 128k transcripts new; all of
them entered the due queue AND the hot set, the queue put them before new content, and nothing was redacted in 8 min.
"""
import json
import os
import shutil
import tempfile
import time
import unittest

import scrubberd
import sweep
from test_scrubberd import KEY1, KEY2, Base, msg

N_BIG = int(os.environ.get("KEEPER_BACKLOG_N", "100000"))  # the brief's 100,000; files on disk, not /tmp (RAM here)


class Enforce(Base):
    def rows(self, verb=None):
        p = os.path.join(self.state, "ledger.tsv")
        rows = open(p).read().splitlines() if os.path.exists(p) else []
        return [r for r in rows if verb is None or r.endswith("\t" + verb)]

    def state_data(self):
        return json.load(open(os.path.join(self.state, "scrubber-state.json")))


class TestModeChangeIsFree(Enforce):
    classes = {"transcripts": "report", "logs": "off", "databases": "off", "archives": "off"}

    def test_report_records_the_first_finding_and_a_switch_queues_only_those(self):
        sessions = self.path("agents", "main", "sessions")
        paths = []
        for i in range(10):
            p = os.path.join(sessions, "s%d.jsonl" % i)
            body = msg("hello", 0) + "\n" + (msg("key " + KEY1, 1) + "\n" if i < 3 else msg("nothing", 1) + "\n")
            self.write(p, body)
            paths.append(p)
        self.scrub()
        self.scrub()
        st = self.state_data()
        first = len(msg("hello", 0)) + 1
        self.assertEqual([st["files"][p]["open_from"] for p in paths[:3]], [first] * 3)
        self.assertEqual([st["files"][p]["open_from"] for p in paths[3:]], [None] * 7)
        self.assertFalse(any("|" in k for k in st["files"]), "one entry per path")
        self.clock.t += 600
        res = self.scrub(self.cfg(classes={"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off"}))
        self.assertEqual(res["due"], 0, "a switch queues nothing new")
        self.assertEqual(res["hot_lag_seconds"], 0)
        st = self.state_data()
        self.assertEqual(st["backlog"], {}, "the three old findings were redacted in the same pass")
        for p in paths[:3]:
            self.assertNotIn(KEY1, self.read(p))
        self.assertEqual(res["redacted"], 3)
        self.assertEqual(len(self.rows("redacted")), 3)
        self.assertIsNotNone(res["enforce"]["transcripts"]["first_redaction"])
        self.assertEqual(res["counts"].get("transcripts.files_read", 0), 0, "no file was re-read from the top")
        import io
        import contextlib
        buf = io.StringIO()
        cfgp = os.path.join(self.tmp, "scrubber.json")
        with contextlib.redirect_stdout(buf):
            self.assertEqual(scrubberd.main(["status", "--config", cfgp]), 0)
        self.assertIn("old_findings count=0 size=0 seconds=0", buf.getvalue())
        self.assertRegex(buf.getvalue(), r"enforce kind=transcripts count=3 time=\S+")


class TestNewContentFirst(Enforce):
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off"}

    def setUp(self):
        super().setUp()
        # 100,000 small transcripts on DISK: /tmp is RAM on the Pi (4 KB a file = 400 MB)
        self.disk = tempfile.mkdtemp(prefix="keeper-backlog-", dir=os.path.expanduser("~/.cache"))
        self.stores = os.path.join(self.disk, "stores")
        os.makedirs(os.path.join(self.stores, "agents", "main", "sessions"))

    def tearDown(self):
        shutil.rmtree(self.disk, ignore_errors=True)
        super().tearDown()

    def build(self, n):
        """n transcripts, each with a finding the report passes recorded (open_from 0); the first 5 hold a FAKE key,
        the others only the recorded place (a key a report pass saw and a later edit removed: cheap to re-read)."""
        sessions = self.path("agents", "main", "sessions")
        sub = [os.path.join(sessions, "d%02d" % k) for k in range(100)]
        for d in sub:
            os.makedirs(d)
        files, index, now = {}, {}, self.clock.t
        for i in range(n):
            p = os.path.join(sub[i % 100], "b%06d.jsonl" % i)
            with open(p, "w") as f:
                f.write(msg(("key " + KEY2) if i < 5 else "an old place, the key since edited away", 0) + "\n")
            st = os.stat(p)
            index[p] = [sweep.CODE["transcripts"], st.st_ino, st.st_size, 1, 0]
            files[p] = {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "ino": st.st_ino, "clean_to": st.st_size,
                        "waiting": False, "open_from": 0, "seen": now - 3600}
        dirs = {d: os.stat(d).st_mtime_ns for d in [self.stores] + [os.path.dirname(sessions), sessions] + sub}
        dirs[os.path.join(self.stores, "agents")] = os.stat(os.path.join(self.stores, "agents")).st_mtime_ns
        data = {"files": files, "dbs": {}, "first_seen": {}, "backups": {}, "files_keying": "path", "index": index,
                "dirs": dirs, "hot": {}, "due": {}, "backlog": {p: now - 3600 for p in files},
                "sweep": {"round": 2, "cursor": None, "rounds_done": 1, "last_round_start": now - 120, "last_round_end": now - 60}}
        os.makedirs(self.state, exist_ok=True)
        with open(os.path.join(self.state, "scrubber-state.json"), "w") as f:
            json.dump(data, f)
        return sessions

    def test_a_key_in_a_hot_file_is_reported_at_once_and_redacted_after_the_wait_with_100000_old_findings(self):
        sessions = self.build(N_BIG)
        cfg = self.cfg(max_seconds=20, sweep_seconds=6)
        hot = os.path.join(sessions, "live.jsonl")
        self.write(hot, msg("hello", 0) + "\n")
        os.utime(sessions)  # a new file: its folder changed, so the directory check finds it
        self.write(hot, msg("hello", 0) + "\n" + msg("pasted " + KEY1, 1) + "\n")
        reported = redacted = None
        backlog, lags, secs = [], [], []
        for k in range(8):
            t0 = time.monotonic()
            res = self.scrub(cfg)
            backlog.append(res["backlog_files"])
            lags.append(res["hot_lag_seconds"])
            secs.append(res["seconds"])
            self.assertLessEqual(res["hot_lag_seconds"], 60 + 20, "pass %d: the hot lag moved" % k)
            self.assertLess(res["sweep"]["hot_files"], 100, "pass %d: the backlog entered the hot set" % k)
            if reported is None and [r for r in self.rows("waiting") if "live.jsonl" in r]:
                reported = k
            if redacted is None and KEY1 not in self.read(hot):
                redacted = k
            self.clock.t += 60 + (time.monotonic() - t0)
            if redacted is not None and k >= 2:
                break
        print("\nbound (%d old findings): reported in pass %s, redacted in pass %s; hot_lag per pass %s; pass seconds %s; "
              "backlog %s; eta %s s" % (N_BIG, reported, redacted, lags, secs, backlog, res["backlog_eta_seconds"]))
        self.assertEqual(reported, 0, "reported in the first pass, as in report mode")
        self.assertIsNotNone(redacted, "redacted after its wait")
        self.assertLessEqual(redacted, 5, "300 s of wait + one pass at 60 s a step")
        self.assertLess(backlog[-1], N_BIG, "the backlog went down")
        self.assertTrue(all(b2 <= b1 for b1, b2 in zip(backlog, backlog[1:])), backlog)
        self.assertEqual(res["enforce"]["transcripts"]["mode"], "enforce")
        self.assertIsNotNone(res["enforce"]["transcripts"]["first_redaction"], "the 5 old keys came out of the backlog")
        self.assertIsNotNone(res["backlog_eta_seconds"])


class TestBacklogShare(TestNewContentFirst):
    """Turn 18, live 03:25-03:34: the due queue never empties on the Pi (zen.db locked by its own server, two big
    databases always cut by the deadline), and turn 17 gave the backlog only the time an EMPTY queue left: 6,199 old
    findings, 0 redacted. Here: one database held locked, one always cut, 1,000 old findings, a key in a hot file."""
    classes = {"transcripts": "enforce", "logs": "off", "databases": "report", "archives": "off"}
    test_a_key_in_a_hot_file_is_reported_at_once_and_redacted_after_the_wait_with_100000_old_findings = None  # its own class runs it

    def test_the_backlog_moves_while_the_due_queue_never_empties(self):
        import sqlite3
        sessions = self.build(1000)
        data = os.path.join(self.stores, "data")
        os.makedirs(data)
        locked, cut = os.path.join(data, "locked.sqlite"), os.path.join(data, "cut.sqlite")
        for p in (locked, cut):
            c = sqlite3.connect(p)
            c.execute("create table t (x text)")
            c.execute("insert into t values ('nothing here')")
            c.commit()
            c.close()
        holder = sqlite3.connect(locked, isolation_level=None)
        holder.execute("BEGIN EXCLUSIVE")  # held for the whole test, like zen-mail's server
        self.addCleanup(holder.close)
        hot = os.path.join(sessions, "live.jsonl")
        self.write(hot, msg("hello", 0) + "\n" + msg("pasted " + KEY1, 1) + "\n")
        cfg = self.cfg(max_seconds=20, sweep_seconds=6)
        backlog, firsts, dues = [], [], []
        reported = redacted = None
        for k in range(6):
            t0 = time.monotonic()
            s = scrubberd.Scrubber(cfg, clock=self.clock)
            real = s.do_db
            def do_db(path, mode, full, deadline, real=real):
                if path != cut:
                    return real(path, mode, full, deadline)
                while time.monotonic() < deadline:  # a big database reads until the deadline and is cut, every pass
                    time.sleep(0.05)
                return False
            s.do_db = do_db
            res = s.run_pass()
            backlog.append(res["backlog_files"])
            firsts.append(res["enforce"]["transcripts"]["first_redaction"])
            dues.append(res["due"])
            self.assertLessEqual(res["hot_lag_seconds"], 60 + 20, "pass %d: new content waited" % k)
            if reported is None and [r for r in self.rows("waiting") if "live.jsonl" in r]:
                reported = k
            if redacted is None and KEY1 not in self.read(hot):
                redacted = k
            self.clock.t += 60 + (time.monotonic() - t0)
        print("\nshare: backlog per pass %s; due per pass %s; first redaction after pass %s; hot key reported pass %s, "
              "redacted pass %s" % (backlog, dues, next((i for i, f in enumerate(firsts) if f), None), reported, redacted))
        self.assertTrue(all(d >= 1 for d in dues[1:]), "the due queue never emptied (the locked and the cut database)")
        self.assertIsNotNone(firsts[1], "the first old redaction within two passes")
        self.assertTrue(all(b2 < b1 for b1, b2 in zip(backlog, backlog[1:]) if b1), backlog)
        self.assertEqual(reported, 0)
        self.assertIsNotNone(redacted)
        self.assertLessEqual(redacted, 5)

    def test_status_says_why_the_old_findings_did_not_move(self):
        self.build(20)
        cfg = self.cfg(max_seconds=20, sweep_seconds=6)
        s = scrubberd.Scrubber(cfg, clock=self.clock)
        s.work_backlog = lambda order, until: None  # the backlog gets no time at all
        res = s.run_pass()
        self.assertIsNone(res["backlog_eta_seconds"])
        self.assertIn(res["backlog_why"], ("no_time", "blocked_by_due"))
        self.assertEqual(res["backlog_stalled_passes"], 1)
        import io
        import contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            scrubberd.main(["status", "--config", os.path.join(self.tmp, "scrubber.json")])
        self.assertRegex(buf.getvalue(), r"old_findings count=20 size=\d+ status=(no_time|blocked_by_due)")
        self.assertIn("old_findings_stalled count=1", buf.getvalue())


class TestMigration(Enforce):
    classes = {"transcripts": "report", "logs": "off", "databases": "off", "archives": "off"}

    def test_mode_keyed_state_is_merged_and_seeded_from_the_ledger(self):
        sessions = self.path("agents", "main", "sessions")
        a, b, c = (os.path.join(sessions, n) for n in ("a.jsonl", "b.jsonl", "c.jsonl"))
        one = msg("hello", 0) + "\n"
        for p in (a, b, c):
            self.write(p, one + msg("x", 1) + "\n" + msg("y", 2) + "\n")
        size = os.path.getsize(a)
        ent = lambda p: {"size": size, "mtime_ns": os.stat(p).st_mtime_ns, "ino": os.stat(p).st_ino, "clean_to": size, "waiting": False}  # noqa: E731
        os.makedirs(self.state)
        old = {"files": {"report|" + a: ent(a), "report|" + b: ent(b), "report|" + c: ent(c),
                         "enforce|" + c: dict(ent(c), clean_to=len(one), waiting=True)},
               "dbs": {}, "first_seen": {}, "backups": {}}
        with open(os.path.join(self.state, "scrubber-state.json"), "w") as f:
            json.dump(old, f)
        import safeout
        with open(os.path.join(self.state, "ledger.tsv"), "w") as f:
            f.write("\t".join(["2026-11-28T10:00:00Z", "sessions", "%s@%d" % (safeout.safe_path(a), len(one)), "-", "d2-anthropic", "L1", "-", "would_redact"]) + "\n")
            f.write("\t".join(["2026-11-28T10:00:00Z", "sessions", "%s@%d" % (safeout.safe_path(a), 999999), "-", "d2-anthropic", "L1", "-", "would_redact"]) + "\n")
        s = scrubberd.Scrubber(self.cfg(), clock=self.clock)
        files = s.state.data["files"]
        self.assertEqual(sorted(files), sorted([a, b, c]))
        self.assertEqual(files[a]["open_from"], len(one), "from the ledger; the offset past its scanned end is ignored")
        self.assertIsNone(files[b]["open_from"], "no finding anywhere: clean")
        self.assertEqual(files[c]["open_from"], len(one), "the enforce entry stopped in a wait there")
        self.assertEqual(files[a]["clean_to"], size, "the report scan record is kept: a switch costs nothing")
        self.assertEqual(s.counts["migrated_open"], 2)

    def test_a_seeded_offset_that_is_not_a_line_start_is_read_from_the_top(self):
        sessions = self.path("agents", "main", "sessions")
        p = os.path.join(sessions, "a.jsonl")
        self.write(p, msg("key " + KEY1, 0) + "\n" + msg("y", 1) + "\n")
        self.scrub()
        st = self.state_data()
        self.assertEqual(st["files"][p]["open_from"], 0)
        st["files"][p]["open_from"] = 7  # an offset in the middle of the first line (an older copy of the file)
        with open(os.path.join(self.state, "scrubber-state.json"), "w") as f:
            json.dump(st, f)
        self.clock.t += 600
        self.scrub(self.cfg(classes={"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off"}))
        self.assertNotIn(KEY1, self.read(p))
        for line in self.read(p).splitlines():
            json.loads(line)


if __name__ == "__main__":
    unittest.main()
