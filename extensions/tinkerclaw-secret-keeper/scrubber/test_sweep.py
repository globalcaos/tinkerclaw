"""Tests for sweep.py and the turn-16 pass: the bound, no starvation, cheap change detection, honest reporting, canaries
that bite. Report mode on scratch trees; every key is invented and carries FAKE; both clocks are injected.
The 200,000-file version is test_scale.py (opt-in, under the test lock)."""
import contextlib
import gzip
import io
import json
import os
import random
import shutil
import sqlite3
import tempfile
import threading
import time
import unittest

import canary
import keeperconf
import safeout
import scrubberd
import sweep
from test_scrubberd import read_state

KEY = "sk-ant-api03-FAKESWEEPONEFAKESWEEPONEFAKE01"
KEY2 = "ghp_" + "FAKESWEEPTWOFAKESWEEPTWOFAKESWEEPTW2"
REPORT = {c: "report" for c in keeperconf.CLASSES}


def line(text):
    return json.dumps({"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": text}]}}) + "\n"


class Clock:
    def __init__(self, t=None):
        self.t = time.time() if t is None else t  # real time by default: the hot set compares with file mtimes

    def __call__(self):
        return self.t


class Mono:
    """A monotonic clock that moves `step` seconds at every reading."""

    def __init__(self, step=0.0):
        self.t, self.step = 1000.0, step

    def __call__(self):
        self.t += self.step
        return self.t


def old_walk(roots, cfg):
    """The walk order before turn 16 (scrubberd.walk), regular files only: the reference the sweep must keep."""
    for root in roots:
        if os.path.isfile(root):
            yield root
            continue
        for dirpath, dirnames, files in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if d not in sweep.SKIP_DIRS and not keeperconf.excluded(cfg, os.path.join(dirpath, d) + "/x"))
            for name in sorted(files):
                p = os.path.join(dirpath, name)
                if os.path.islink(p) or keeperconf.excluded(cfg, p) or not os.path.isfile(p):
                    continue
                yield p


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-sweep-")
        self.stores = os.path.join(self.tmp, "stores")
        for d in ("agents/main/sessions", "logs", "data"):
            os.makedirs(os.path.join(self.stores, d))
        self.state_dir = os.path.join(self.tmp, "state")
        self.clock = Clock()
        self.mono = Mono()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def cfg(self, **over):
        c = {"recipients": os.path.join(self.tmp, "no-recipients.txt"), "spool": os.path.join(self.tmp, "spool"),
             "state_dir": self.state_dir, "backups_dir": os.path.join(self.tmp, "backups"), "kill_switch": os.path.join(self.tmp, "STOP"),
             "keeper_socket": os.path.join(self.tmp, "no-keeper.sock"), "roots": [self.stores], "classes": dict(REPORT)}
        c.update(over)
        p = os.path.join(self.tmp, "scrubber.json")
        with open(p, "w") as f:
            json.dump(c, f)
        return keeperconf.load(p)

    def write(self, rel, text="", mode="a"):
        p = os.path.join(self.stores, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, mode) as f:
            f.write(text)
        return p

    def scrub(self, cfg=None, full=False, mono=None):
        return scrubberd.Scrubber(cfg or self.cfg(), clock=self.clock, monotonic=mono or self.mono).run_pass(full=full)

    def ledger_paths(self):
        p = os.path.join(self.state_dir, "ledger.tsv")
        if not os.path.exists(p):
            return []
        return [r.split("\t")[2] for r in open(p).read().splitlines()]

    def reported(self, path):
        sp = safeout.safe_path(path)
        return sum(1 for loc in self.ledger_paths() if loc.split("@")[0].split("!")[0].split("#")[0] == sp)

    def state(self):
        return read_state(self.state_dir)


class NoSweep:
    """While active, passes run the hot phase and the queue only: what they find, they found without the sweep."""

    def __enter__(self):
        self.orig = sweep.Sweeper.sweep
        sweep.Sweeper.sweep = lambda self, until: False
        return self

    def __exit__(self, *a):
        sweep.Sweeper.sweep = self.orig


class TestExcluder(Base):
    def test_same_answer_as_excluded(self):
        cfg = self.cfg(never=["*/secret-dir/*", "*.kdbx", "*FAKE-NEVER*"])
        ex = keeperconf.Excluder(cfg)
        names = ["s.jsonl", ".env", "x.env", ".env.local", "id_rsa", "id_rsa.pub", "id_ed25519_lab", "a.key", "b.pem",
                 "auth-profiles.json", "auth-profiles-2.json", "db-wal", "db-shm", "db-journal", "whatsmeow.db", "vault.kdbx",
                 "x", "notes.md", "a FAKE-NEVER b.txt", "env", "key", "pem.txt"]
        dirs = ["", ".git", "credentials", ".ssh", "keeper-backups", "whatsmeow-store", "secret-dir", "a/.git/b", "logs"]
        paths = []
        for d in dirs:
            for n in names:
                paths.append(os.path.join(self.stores, d, n))
            paths.append(os.path.join(self.stores, d) + "/x")
        paths += [self.state_dir, self.state_dir + "/ledger.tsv", cfg["spool"] + "/o", cfg["backups_dir"],
                  self.stores + "//double/s.jsonl", self.stores + "/./s.jsonl", self.stores + "/a/../.env", "relative/.env",
                  self.stores + "/trailing/", self.state_dir + "x/not-own.jsonl"]
        for p in paths:
            self.assertEqual(ex(p), keeperconf.excluded(cfg, p), p)
        self.assertGreater(sum(map(ex, paths)), 50)
        self.assertGreater(sum(not ex(p) for p in paths), 10)

    def test_same_answer_on_random_paths_for_every_shape_of_pattern(self):
        pieces = ["/", "/", "/", "x", "a", "b", "c", "ab", "bc", ".", "-", "_", " ", "\n", "q", "z", "env", ".env", ".git",
                  "whatsmeow", "credentials", ".key", ".pem", "id_rsa", "id_ed25519", "auth-profiles", ".json", ".ssh",
                  "keeper-backups", "-wal", "-shm", "-journal", "secret-dir", ".dat", "FAKE", "*", "?", "[", "]", "dir",
                  "pre", "abs", "é"]
        shapes = [None, "*.x", "*q*z", "*q*z*", "*a?c", "*[ab].dat", "pre*", "/abs/*", "x*y", "**dir**", "*", "**", "", "?",
                  "*a*b*c", "*ab*bc", "*/dir*/f", "*]x", "*[", "*FAKE*.json", "*.dat*", "*/abs", "a*", "*é"]
        rng = random.Random(28)
        paths = [("/" if rng.random() < 0.95 else "") + "".join(rng.choice(pieces) for _ in range(rng.randrange(1, 9)))
                 for _ in range(2500)]
        seen = set()
        for shape in shapes:
            cfg = self.cfg(never=[] if shape is None else [shape])
            ex = keeperconf.Excluder(cfg)
            for p in paths:
                want = keeperconf.excluded(cfg, p)
                seen.add((shape, want))
                self.assertEqual(ex(p), want, "%r with %r" % (p, shape))
        for shape in shapes:
            if shape not in ("", "?"):
                self.assertIn((shape, True), seen, "no random path was excluded under %r" % shape)


class TestOrder(Base):
    def tree(self):
        for rel in ("agents/main/sessions/a.jsonl", "agents/main/sessions/B.jsonl", "agents/main/sessions/a-b/x.jsonl",
                    "agents/main/sessions/a.b/y.jsonl", "agents/main/sessions/a/z.jsonl", "agents/main/sessions/a/deep/w.jsonl",
                    "agents/main/sessions/_u.jsonl", "logs/1.log", "logs/10.log", "logs/2.log", "logs/node_modules/n.log",
                    "logs/.git/g.log", "logs/k.key", "data/x.json", "data/sub/y.log"):
            self.write(rel, "")
        os.symlink(os.path.join(self.stores, "logs", "1.log"), os.path.join(self.stores, "logs", "link.log"))
        os.mkfifo(os.path.join(self.stores, "logs", "fifo.log"))

    def swept(self, cfg, roots=None, constraint=None):
        sw = sweep.Sweeper({"files": {}, "dbs": {}}, cfg, lambda p: None, lambda c, p, st: False, keeperconf.Excluder(cfg), self.clock, self.mono)
        out = []
        for root in roots or cfg["roots"]:
            out += [root if os.path.isfile(root) else os.path.join(root, *rel, name) for rel, name in sw.iter_root(root, constraint)]
        return out

    def test_order_is_the_old_walk_order(self):
        self.tree()
        cfg = self.cfg(roots=[os.path.join(self.stores, "agents"), os.path.join(self.stores, "logs"), os.path.join(self.stores, "data"),
                              os.path.join(self.stores, "logs", "1.log")])
        self.assertEqual(self.swept(cfg), list(old_walk(cfg["roots"], cfg)))

    def test_resume_from_every_position_gives_the_rest(self):
        self.tree()
        cfg = self.cfg(roots=[os.path.join(self.stores, "agents")])
        root = cfg["roots"][0]
        order = self.swept(cfg)
        self.assertGreater(len(order), 5)
        for k, p in enumerate(order):
            rel = os.path.relpath(os.path.dirname(p), root)
            parts = () if rel == "." else tuple(rel.split(os.sep))
            self.assertEqual(self.swept(cfg, constraint=(parts, os.path.basename(p))), order[k + 1:], p)

    def test_a_fifo_is_never_opened(self):
        self.tree()
        cfg = self.cfg()
        t = threading.Thread(target=self.scrub, args=(cfg,), daemon=True)
        t.start()
        t.join(20)
        self.assertFalse(t.is_alive(), "the pass hung on a FIFO")


class TestNoStarvation(Base):
    def test_a_cut_pass_goes_on_where_it_stopped(self):
        names = []
        for r in ("r1", "r2", "r3"):
            for i in range(40):
                names.append(self.write("%s/sessions/%02d.jsonl" % (r, i), line("nothing")))
        last = names[-1]
        self.write(os.path.relpath(last, self.stores), line("key " + KEY))
        cfg = self.cfg(roots=[os.path.join(self.stores, r) for r in ("r1", "r2", "r3")], max_seconds=30, sweep_seconds=10)
        orig = sweep.CHECK_EVERY
        sweep.CHECK_EVERY = 1
        try:
            cursors, passes = [], 0
            while not self.reported(last) and passes < 60:
                self.scrub(cfg, mono=Mono(step=0.2))  # every clock reading costs 0.2 s: a pass sweeps about 50 files
                passes += 1
                sw = self.state()["sweep"]
                cur = sw["cursor"]
                if cur:
                    cursors.append((sw["round"], os.path.join(cur["root"], *cur["rel"], cur["after"])))
        finally:
            sweep.CHECK_EVERY = orig
        self.assertTrue(self.reported(last), "the last file in walk order was never read")
        self.assertGreater(passes, 3, "the budget did not cut the passes: the test proves nothing")
        pos = [(rnd, names.index(c)) for rnd, c in cursors]
        self.assertEqual(pos, sorted(pos), "inside a round, a pass started again from the first root")
        self.assertGreaterEqual(len([p for p in pos if p[0] == 1]), 1, "the first round was not cut: nothing to resume")
        self.assertGreaterEqual(len(pos), 3)
        self.assertGreaterEqual(self.state()["sweep"]["rounds_done"], 1)

    def test_a_big_transcript_is_read_across_passes_with_no_line_twice(self):
        p = self.write("agents/main/sessions/big.jsonl", "".join(line("row %d %s" % (i, KEY if i in (10, 1990) else "-")) for i in range(2000)))
        cfg = self.cfg(max_seconds=30, sweep_seconds=10)
        lines_read, passes = 0, 0
        while passes < 20:
            res = self.scrub(cfg, mono=Mono(step=0.05))  # a line costs 0.05 s: about 600 lines a pass
            lines_read += res["counts"].get("transcripts.lines_read", 0)
            passes += 1
            if res["status"] == "complete":
                break
        self.assertEqual(lines_read, 2000)
        self.assertGreater(passes, 1, "one pass read it all: the deadline inside a file was not exercised")
        self.assertEqual(self.reported(p), 2, "each finding reported exactly once")


    def db(self, name, rows, key_row=None):
        p = os.path.join(self.stores, "data", name)
        con = sqlite3.connect(p)
        con.execute("CREATE TABLE t(body TEXT)")
        con.executemany("INSERT INTO t VALUES (?)", [("row %d %s" % (i, KEY if i == key_row else "-"),) for i in range(rows)])
        con.commit()
        con.close()
        return p

    def test_a_big_database_cut_by_the_deadline_does_not_hold_a_small_one_back(self):
        big = self.db("a-big.sqlite", 20000)  # sorts first, noticed in the same pass
        small = self.db("b-small.sqlite", 3, key_row=1)
        cfg = self.cfg(max_seconds=30, sweep_seconds=10)
        for _ in range(2):
            self.scrub(cfg, mono=Mono(step=0.01))  # a row costs 0.01 s: the big one needs more than a pass
        self.assertEqual(self.reported(small), 1, "the small database waited behind the big one")
        self.assertIn(big, self.state()["due"], "the big one finished: the test did not cut it")

    def test_databases_keep_a_share_while_a_big_transcript_is_due(self):
        self.write("agents/main/sessions/big.jsonl", "".join(line("row %d" % i) for i in range(20000)))
        small = self.db("small.sqlite", 3, key_row=1)
        cfg = self.cfg(max_seconds=30, sweep_seconds=10)
        self.scrub(cfg, mono=Mono(step=0.01))
        self.scrub(cfg, mono=Mono(step=0.01))
        self.assertIn(os.path.join(self.stores, "agents/main/sessions/big.jsonl"), self.state()["due"], "the transcript was not cut")
        self.assertEqual(self.reported(small), 1, "the database got no time while a transcript was due")


    def test_a_locked_database_does_not_hold_the_pass(self):
        p = self.db("locked.sqlite", 3, key_row=1)
        writer = sqlite3.connect(p, isolation_level=None)
        writer.execute("BEGIN EXCLUSIVE")  # a writer that keeps its lock (Zen Mail's server did for days)
        try:
            cfg = self.cfg(max_seconds=6, sweep_seconds=2)
            t = time.monotonic()
            res = scrubberd.Scrubber(cfg, clock=self.clock).run_pass()  # the real monotonic clock
            took = time.monotonic() - t
        finally:
            writer.execute("ROLLBACK")
            writer.close()
        self.assertLess(took, 6 + 3, "the pass waited for the lock past its budget")
        self.assertEqual(res["status"], "incomplete")
        self.assertIn(p, self.state()["due"], "not read, so it must stay due")
        self.assertTrue(any(k.startswith("errors.databases.") for k in res["counts"]), res["counts"])
        res = self.scrub(cfg)
        self.assertEqual(self.reported(p), 1)
        self.assertEqual(res["status"], "complete")


class TestHotAndDirs(Base):
    def round(self, cfg):
        res = self.scrub(cfg)
        self.assertEqual(res["status"], "complete")
        return res

    def test_a_new_file_is_found_by_the_directory_check(self):
        cfg = self.cfg()
        self.write("agents/main/sessions/old.jsonl", line("nothing"))
        self.round(cfg)
        self.clock.t += 5
        p = self.write("agents/main/sessions/new.jsonl", line("key " + KEY))
        with NoSweep():
            res = self.scrub(cfg)
        self.assertEqual(self.reported(p), 1)
        self.assertEqual(res["counts"].get("sweep.found_new"), 1)

    def test_an_append_to_a_hot_file_is_seen_without_the_sweep(self):
        cfg = self.cfg()
        p = self.write("logs/app.log", "start\n")
        self.round(cfg)
        self.write("logs/app.log", "Authorization: Bearer %s\n" % KEY2)
        with NoSweep():
            self.scrub(cfg)
        self.assertEqual(self.reported(p), 1)

    def test_an_append_to_a_cold_file_waits_for_the_sweep_only(self):
        cfg = self.cfg()
        p = self.write("logs/cold.log", "start\n")
        t = time.time() - 10 * 86400
        os.utime(p, (t, t))
        self.round(cfg)
        self.scrub(cfg)  # a file read because it was new stays hot until a pass sees it quiet and old
        self.assertNotIn(p, self.state()["hot"])
        with open(p, "a") as f:
            f.write("Authorization: Bearer %s\n" % KEY2)
        os.utime(p, (t + 1, t + 1))  # an append to a file quiet for days: the hot set does not hold it
        with NoSweep():
            self.scrub(cfg)
        self.assertEqual(self.reported(p), 0, "found without the sweep: the test does not test the sweep")
        self.scrub(cfg)
        self.assertEqual(self.reported(p), 1)

    def test_a_file_is_opened_once_to_learn_its_class(self):
        cfg = self.cfg()
        for i in range(5):
            self.write("data/x%d.json" % i, "{}")
            self.write("agents/main/sessions/s%d.jsonl" % i, line("nothing"))
        opened = []
        orig = scrubberd.sniff
        scrubberd.sniff = lambda p: (opened.append(p), orig(p))[1]
        try:
            for _ in range(3):
                self.scrub(cfg)
        finally:
            scrubberd.sniff = orig
        self.assertEqual(sorted(opened), sorted(set(opened)))
        self.assertEqual(len(opened), 10)

    def test_a_growing_head_is_classed_again(self):
        cfg = self.cfg()
        p = self.write("data/later.sqlite", "")
        self.round(cfg)
        self.assertEqual(self.state()["index"][p][0], "n")
        con = sqlite3.connect(p)  # the same inode, now a database
        con.execute("CREATE TABLE t(body TEXT)")
        con.execute("INSERT INTO t VALUES (?)", ("key " + KEY,))
        con.commit()
        con.close()
        self.scrub(cfg)
        self.assertEqual(self.state()["index"][p][0], "d")
        self.assertEqual(self.reported(p), 1)

    def test_a_replaced_file_is_classed_again(self):
        cfg = self.cfg()
        p = self.write("data/blob.bin", "plain")
        self.round(cfg)
        tmp = p + ".tmp"
        with gzip.open(tmp, "wb") as f:
            f.write(line("archived " + KEY).encode())
        old = time.time() - 3600
        os.utime(tmp, (old, old))
        os.replace(tmp, p)
        self.scrub(cfg)
        self.assertEqual(self.state()["index"][p][0], "a")
        self.assertEqual(self.reported(p), 1)

    def test_a_round_forgets_deleted_files(self):
        cfg = self.cfg()
        keep = self.write("agents/main/sessions/keep.jsonl", line("nothing"))
        gone = self.write("agents/main/sessions/gone.jsonl", line("nothing"))
        self.round(cfg)
        self.assertIn(gone, self.state()["files"])
        os.remove(gone)
        self.round(cfg)
        st = self.state()
        self.assertNotIn(gone, st["index"])
        self.assertNotIn(gone, st["files"])
        self.assertIn(keep, st["files"])


class TestReport(Base):
    def test_complete_means_every_root_was_covered(self):
        cfg = self.cfg()
        for i in range(100):
            self.write("agents/main/sessions/%03d.jsonl" % i, line("nothing"))
        orig = sweep.CHECK_EVERY
        sweep.CHECK_EVERY = 1
        try:
            cut = self.scrub(self.cfg(max_seconds=9, sweep_seconds=3), mono=Mono(step=1.0))
        finally:
            sweep.CHECK_EVERY = orig
        self.assertEqual(cut["status"], "incomplete")
        self.assertIsNone(cut["sweep_age_seconds"], "no round ended yet: the age is unknown, not zero")
        done = self.scrub(cfg)
        self.assertEqual(done["status"], "complete")
        self.assertEqual(done["due"], 0)
        self.assertEqual(done["hot_lag_seconds"], 0)
        self.assertEqual(done["poisoned"], 0)
        self.assertIsInstance(done["sweep_age_seconds"], int)
        last = json.load(open(os.path.join(self.state_dir, "last-pass.json")))
        for k in ("sweep_age_seconds", "hot_lag_seconds", "due", "poisoned", "canaries_overdue", "sweep"):
            self.assertIn(k, last)

    def test_status_prints_coverage(self):
        self.write("agents/main/sessions/a.jsonl", line("nothing"))
        cfg = self.cfg()
        self.scrub(cfg)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            scrubberd.main(["status", "--config", cfg["path"]])
        out = buf.getvalue()
        for want in ("last_pass status=complete", "sweep seconds=", "hot_lag seconds=0", "due count=0", "poisoned count=0",
                     "canaries count=0 kind=overdue"):
            self.assertIn(want, out)

    def test_the_heartbeat_carries_coverage_as_integers(self):
        self.write("agents/main/sessions/a.jsonl", line("nothing"))
        cfg = self.cfg()
        res = self.scrub(cfg)
        hb = scrubberd.heartbeat_payload(cfg, res)
        for k in ("sweep_age", "hot_lag", "due", "poisoned", "canaries_overdue"):
            self.assertIsInstance(hb[k], int, k)


class Boom(BaseException):
    """A pass killed inside a read (the kernel's OOM killer, the unit's timeout): nothing in the pass catches it."""


class TestPoison(Base):
    def test_a_file_that_kills_two_passes_is_set_aside_until_the_code_changes(self):
        cfg = self.cfg()
        db = os.path.join(self.stores, "data", "huge.sqlite")
        con = sqlite3.connect(db)
        con.execute("CREATE TABLE t(body TEXT)")
        con.execute("INSERT INTO t VALUES ('nothing')")
        con.commit()
        con.close()
        self.write("agents/main/sessions/s.jsonl", line("nothing"))
        orig = scrubberd.Scrubber.do_db

        def dies(self, *a, **k):
            raise Boom()

        scrubberd.Scrubber.do_db = dies
        try:
            for _ in range(2):
                with self.assertRaises(Boom):
                    self.scrub(cfg)
            res = self.scrub(cfg)  # strike two: set aside, the rest of the pass goes on
        finally:
            scrubberd.Scrubber.do_db = orig
        self.assertEqual(res["poisoned"], 1)
        self.assertEqual(res["status"], "incomplete", "a file set aside is a file not covered")
        self.assertEqual(self.state()["poison"][db]["code"], scrubberd.code_hash())
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            scrubberd.main(["status", "--config", cfg["path"]])
        self.assertIn("poisoned path=" + safeout.safe_path(db), buf.getvalue())
        # skipped while the code is the same, even when the file changes
        con = sqlite3.connect(db)
        con.execute("INSERT INTO t VALUES ('more')")
        con.commit()
        con.close()
        res = self.scrub(cfg)
        self.assertEqual(res["counts"].get("skipped_poisoned"), 1)
        self.assertEqual(res["poisoned"], 1)
        s = scrubberd.Scrubber(cfg, clock=self.clock, monotonic=self.mono)
        s.code = "0123456789ab"  # a fixed scrubber: one more try, and it works
        s.state.data["due"][db] = [self.clock(), 0]
        res = s.run_pass()
        self.assertEqual(res["poisoned"], 0)
        self.assertEqual(res["status"], "complete")


class TestCanariesBite(Base):
    def plant(self):
        paths = {"jsonl": os.path.join(self.stores, "agents/main/sessions/keeper-canary/keeper-canary-t.jsonl"),
                 "whole": os.path.join(self.stores, "agents/main/sessions/keeper-canary/keeper-canary-t-whole.jsonl"),
                 "log": os.path.join(self.stores, "logs/keeper-canary-t.log"), "sqlite": os.path.join(self.stores, "data/keeper-canary.sqlite"),
                 "gz": os.path.join(self.stores, "logs/keeper-canary-t.log.gz")}
        cfg = self.cfg()
        canary.save_registry(cfg, {"canaries": canary.plant(paths, self.clock(), deadline_hours=72)})
        return cfg

    def check(self, cfg):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = canary.main(["check", "--config", cfg["path"]])
        return rc, buf.getvalue()

    def test_an_unreported_canary_is_overdue_the_same_hour(self):
        cfg = self.plant()
        res = self.scrub(cfg)  # the archive is younger than wait_seconds: deferred, so not reported yet
        self.assertEqual(res["canaries_overdue"], 0, "inside the bound: pending, not overdue")
        rc, out = self.check(cfg)
        self.assertEqual(rc, 0)
        self.assertEqual(out.count("status=reported"), 9)
        self.assertEqual(out.count("status=pending"), 1)
        reg = canary.load_registry(cfg)  # an hour later (the CLI reads the real clock: the registry is aged instead)
        for e in reg["canaries"]:
            e["planted"] -= canary.REPORT_SECONDS + 1
        canary.save_registry(cfg, reg)
        rc, out = self.check(cfg)
        self.assertEqual(rc, 1, "an overdue canary must fail the check")
        self.assertIn("canaries count=1 kind=overdue", out)
        self.assertRegex(out, r"canary rule=d2-apify location=\S+keeper-canary-t\.log\.gz archive seconds=9\d\d status=overdue")
        # the scrubber's own count, the one the heartbeat carries: computed from the ledger rows written since last time
        s = scrubberd.Scrubber(cfg, clock=self.clock, monotonic=self.mono)
        overdue_now = canary.overdue(cfg, s.state.data, self.clock())
        self.assertEqual(overdue_now, 1)
        # the archive is closed for wait_seconds now: the next pass reads it, the canary is reported
        old = time.time() - 3600
        gz = os.path.join(self.stores, "logs/keeper-canary-t.log.gz")
        os.utime(gz, (old, old))
        res = self.scrub(cfg)
        self.assertEqual(res["canaries_overdue"], 0)
        rc, out = self.check(cfg)
        self.assertEqual(rc, 0)
        self.assertEqual(out.count("status=reported"), 10)

    def test_the_count_reads_only_new_ledger_bytes(self):
        cfg = self.plant()
        self.scrub(cfg)
        st = self.state()
        off = st["canary_ledger"]["offset"]
        self.assertEqual(off, os.path.getsize(cfg["ledger"]))
        self.assertEqual(len(st["canary_ledger"]["reported"]), 9)


if __name__ == "__main__":
    unittest.main()
