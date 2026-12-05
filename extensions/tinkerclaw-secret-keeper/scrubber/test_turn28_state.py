"""Turn 28: the live scrubber's state is a database (statedb.py), opened only under the pass lock."""
import contextlib
import fcntl
import io
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import scrubberd
import statedb
from test_scrubberd import KEY1, Base, msg, read_state, sha

HERE = os.path.dirname(os.path.abspath(__file__))
ODD = os.fsdecode(b"/x/odd-\xff.jsonl")  # a name that is not UTF-8, as one live path is
REPORT = {"transcripts": "report", "logs": "report", "databases": "report", "archives": "report"}


def old_state():
    """A state file as the code before turn 28 wrote it, every map and single value filled."""
    ent = {"size": 40, "mtime_ns": 1_790_000_000_123_456_789, "ino": 12345, "clean_to": 20, "waiting": True, "open_from": 7,
           "seen": 1764812345.123456}
    return {
        "files": {"/x/a.jsonl": ent, ODD: dict(ent, waiting=False, open_from=None), "/x/c.jsonl": dict(ent, incomplete=True),
                  "/x/d.gz": {"size": 9, "mtime_ns": 5, "waiting": True, "open_from": None},
                  "/x/é \"q\" \\ \n.log": dict(ent, seen=1.5e-07, note=["kept", -2])},
        "dbs": {"report|/x/s.sqlite": {"sig": [1, 2], "watermarks": {"t": 9}, "waiting": False},
                "enforce|/x/s.sqlite": {"sig": "s", "watermarks": {}, "waiting": True}},
        "first_seen": {"0123456789abcdef01234567": 1764812345.5},
        "backups": {"/x/s.sqlite": {"file": "/b/s.sqlite.age", "time": "2026-12-01T00:00:00Z", "bytes": 4096, "sealed": "x"}},
        "too_big": {"/x/a.jsonl": {"offset": 0, "length": 5, "lines": 1, "size": 9, "mtime_ns": 5, "seen": "2026-12-01T00:00:00Z"}},
        "index": {"/x/a.jsonl": ["t", 12345, -1, 3, 0], ODD: ["t", 1, 40, 2, 2], "/x/n.bin": ["n", 7, 12, 3, 0]},
        "dirs": {"/x": 1_790_000_000_000_000_000, "/x/y": 0},
        "hot": {"/x/a.jsonl": 1764812345.25},
        "due": {"/x/a.jsonl": [1764812345.75, 0], "/x/c.jsonl": [100.5, 1, 200.25]},
        "backlog": {"/x/a.jsonl": 1764812000.125},
        "poison": {"/x/c.jsonl": {"since": "2026-12-01T00:00:00Z", "code": "0123456789ab"}},
        "strikes": {"/x/c.jsonl": 1},
        "sweep": {"round": 3, "cursor": {"root": "/x", "rel": ["y"], "after": "b"}, "rounds_done": 2, "round_files": 17},
        "enforce_log": {"transcripts": {"mode": "enforce", "since": "x", "first_redaction": None, "redacted": 3}},
        "canary_ledger": {"offset": 123456, "reported": {"abc": 1764812345.0}},
        "files_keying": "path", "forensics_class": True, "tails_repaired": True, "keeper_down_since": None,
        "backlog_stall": 0, "unconfirmed_seeded": "2026-11-30T00:00:00Z", "quota_blocked_since": None,
    }


class OldFile(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="keeper-t28-")
        self.addCleanup(shutil.rmtree, self.d, True)
        self.json_path = os.path.join(self.d, "scrubber-state.json")
        self.db = os.path.join(self.d, "scrubber-state.db")
        self.dump(old_state())

    def dump(self, st):
        with open(self.json_path, "w", encoding="utf-8") as f:
            f.write(json.dumps(st, separators=(",", ":")))  # as the old save() wrote it

    def exported(self):
        out = os.path.join(self.d, "out.json")
        statedb.export_json(self.db, out)
        with open(out, encoding="utf-8") as f:
            return json.load(f)

    def expected(self):
        want = old_state()
        for e in want["files"].values():
            e.setdefault("open_from", None)
        return want


class TestImport(OldFile):
    def identity(self):
        st = os.stat(self.json_path)
        return sha(self.json_path), st.st_mtime_ns, st.st_ino

    def test_the_first_run_keeps_every_mark_and_leaves_the_old_file_as_it_was(self):
        before = self.identity()
        self.assertTrue(statedb.sync_from_json(self.json_path, self.db))
        self.assertEqual(self.identity(), before)
        self.assertEqual(self.exported(), self.expected())
        self.assertEqual(os.stat(self.db).st_mode & 0o777, 0o600)
        self.assertFalse(statedb.sync_from_json(self.json_path, self.db), "once")
        os.utime(self.json_path)  # touched, same content: still the file it was made from
        self.assertFalse(statedb.sync_from_json(self.json_path, self.db))

    def test_every_cut_of_the_stream_reads_the_same(self):
        real = statedb._Stream.__init__.__defaults__
        self.addCleanup(setattr, statedb._Stream.__init__, "__defaults__", real)
        for chunk in list(range(1, 24)) + [61, 997]:
            statedb._Stream.__init__.__defaults__ = (chunk,)
            got = {}
            for name, key, value in statedb.read_json(self.json_path):
                if key is None:
                    got[name] = value
                else:
                    got.setdefault(name, {})[key] = value
            self.assertEqual(got, old_state(), "chunk %d" % chunk)

    def test_a_half_done_import_is_done_again(self):
        with open(self.db + ".import", "wb") as f:
            f.write(b"half a database")
        self.assertTrue(statedb.sync_from_json(self.json_path, self.db))
        self.assertFalse(os.path.exists(self.db + ".import"))
        self.assertEqual(self.exported(), self.expected())

    def test_a_database_that_does_not_read_is_never_replaced_by_the_old_file(self):
        statedb.sync_from_json(self.json_path, self.db)
        with open(self.db, "r+b") as f:
            f.write(b"not a database at all " * 8)
        before = sha(self.db)
        with self.assertRaises(sqlite3.DatabaseError):
            statedb.sync_from_json(self.json_path, self.db)
        self.assertEqual(sha(self.db), before)


class TestLongListing(OldFile):
    def test_a_long_listing_sorts_as_sorted_does(self):
        names = ["b%03d" % ((i * 37) % 50) for i in range(50)] + ["z", "A", "é", "", "\U0001f600",
                                                                 os.fsdecode(b"a\xff"), os.fsdecode(b"\xfe")]
        real = statedb.NAMES_IN_MEMORY
        self.addCleanup(setattr, statedb, "NAMES_IN_MEMORY", real)
        statedb.NAMES_IN_MEMORY = 7
        state = statedb.State(self.db, self.json_path)
        state.open()
        state.begin()
        try:
            self.assertEqual(list(state.data.sorted_names(iter(names))), sorted(names))
            self.assertEqual(list(state.data.sorted_names(iter(names[::-1]))), sorted(names), "a second listing")
            for some in (names[:7], names[:14], names[:1], []):
                self.assertEqual(list(state.data.sorted_names(iter(some))), sorted(some), "%d names" % len(some))
        finally:
            state.end()


class TestUnderTheLock(Base):
    def make_db(self):
        path = self.path("data", "notes.sqlite")
        con = sqlite3.connect(path)
        con.execute("CREATE TABLE notes(body TEXT)")
        con.commit()
        con.close()
        return path

    def test_what_another_writer_saved_after_this_one_started_is_not_lost(self):
        db = self.make_db()
        cfg = self.cfg(classes=dict(REPORT))
        first = scrubberd.Scrubber(cfg, clock=self.clock)  # before turn 28 this read the state
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(scrubberd.main(["backup", db, "--config", cfg["path"]]), 0)
        first.run_pass()
        self.assertIn(db, read_state(self.state)["backups"])

    def test_a_pass_that_cannot_lock_reads_nothing(self):
        os.makedirs(self.state, exist_ok=True)
        with open(os.path.join(self.state, "scrubber.lock"), "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertEqual(scrubberd.Scrubber(self.cfg(), clock=self.clock).run_pass(), {"status": "busy"})
        self.assertEqual(sorted(os.listdir(self.state)), ["scrubber.lock"])


CHILD = """
import os, signal, sys
sys.path.insert(0, sys.argv[4])
import keeperconf, scrubberd
save, read = scrubberd.Scrubber.maybe_save, scrubberd.Scrubber.do_lines
n = [0]
def maybe_save(self):
    self.last_save = float("-inf")  # save between every two files
    save(self)
def do_lines(self, path, *a, **k):
    n[0] += 1
    if n[0] == int(sys.argv[3]):
        os.kill(os.getpid(), signal.SIGKILL)
    done = read(self, path, *a, **k)
    with open(sys.argv[2], "a") as f:
        f.write(path + "\\n")
    return done
scrubberd.Scrubber.maybe_save, scrubberd.Scrubber.do_lines = maybe_save, do_lines
scrubberd.Scrubber(keeperconf.load(sys.argv[1])).run_pass()
"""


class TestKilledPass(Base):
    def test_no_file_that_was_not_read_loses_its_mark(self):
        files = [self.path("agents", "main", "sessions", "s%d.jsonl" % i) for i in range(6)]
        for p in files:
            self.write(p, msg("first") + "\n")
        cfg = self.cfg(classes=dict(REPORT), max_seconds=60)
        scrubberd.Scrubber(cfg).run_pass()
        for p in files:
            with open(p, "a") as f:
                f.write(msg("more", 1) + "\n")
        child, log = os.path.join(self.tmp, "child.py"), os.path.join(self.tmp, "read.log")
        with open(child, "w") as f:
            f.write(CHILD)
        r = subprocess.run([sys.executable, "-I", "-B", child, cfg["path"], log, "4", HERE], capture_output=True, timeout=120)
        self.assertEqual(r.returncode, -signal.SIGKILL, r.stderr[-2000:])
        read = self.read(log).splitlines()
        self.assertEqual(len(read), 3)
        st = read_state(self.state)
        recorded = [p for p in files if st["files"][p]["clean_to"] == os.path.getsize(p)]
        self.assertTrue(recorded, "a save between two files kept what was done")
        for p in files:
            if p not in read:
                self.assertNotIn(p, recorded, "never clean without being read")
                self.assertIn(p, st["due"], "still to be read")
        for p in read:
            self.assertTrue(p in recorded or p in st["due"])
        res = scrubberd.Scrubber(cfg).run_pass()
        self.assertEqual(res["due"], 0)
        st = read_state(self.state)
        for p in files:
            self.assertEqual(st["files"][p]["clean_to"], os.path.getsize(p))


class TestGoneEntriesLeave(Base):
    def test_every_map_forgets_a_deleted_file_and_the_backup_record_stays(self):
        gone, kept = (self.path("agents", "main", "sessions", n) for n in ("gone.jsonl", "kept.jsonl"))
        for p in (gone, kept):
            self.write(p, msg("nothing") + "\n")
        cfg = self.cfg(classes=dict(REPORT))
        self.scrub(cfg)
        data = scrubberd.Scrubber(cfg, clock=self.clock).state.data
        data["strikes"][gone] = 1
        data["poison"][gone] = {"since": "x", "code": "0123456789ab"}
        data["too_big"][gone] = {"offset": 0, "length": 1}
        data["dbs"]["report|" + gone] = {"sig": 1, "watermarks": {}, "waiting": False}
        data["backups"][gone] = {"file": "/b", "bytes": 1}
        data["backlog"][gone] = 1.0
        os.remove(gone)
        self.clock.t += 600
        self.scrub(cfg)
        self.scrub(cfg)  # wherever the round stood, a whole one has run since the delete
        st = read_state(self.state)
        for name in ("index", "files", "due", "backlog", "hot", "strikes", "poison", "too_big"):
            self.assertNotIn(gone, st[name], name)
        self.assertNotIn("report|" + gone, st["dbs"])
        self.assertIn(gone, st["backups"], "it restores a database")
        self.assertIn(kept, st["files"])


class TestNameThatIsNotUtf8(Base):
    def test_it_is_tracked_and_not_read_twice(self):
        p = self.path("agents", "main", "sessions", os.fsdecode(b"odd-\xff.jsonl"))
        self.write(p, msg("key " + KEY1) + "\n")
        cfg = self.cfg(classes=dict(REPORT))
        first = self.scrub(cfg)
        self.assertEqual({k: v for k, v in first["counts"].items() if k.startswith("errors")}, {})
        self.assertEqual(first["counts"].get("transcripts.files_read"), 1)
        self.clock.t += 600
        again = self.scrub(cfg)
        self.assertEqual(again["counts"].get("transcripts.files_read", 0), 0)
        self.assertIn(p, read_state(self.state)["files"])


class TestGoingBackAndForward(Base):
    def setUp(self):
        super().setUp()
        self.p = self.path("agents", "main", "sessions", "a.jsonl")
        self.write(self.p, msg("key " + KEY1) + "\n")
        self.c = self.cfg(classes=dict(REPORT))
        self.scrub(self.c)
        self.old = os.path.join(self.state, "scrubber-state.json")
        self.db = os.path.join(self.state, "scrubber-state.db")

    def export(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = scrubberd.main(["export-json", "--config", self.c["path"]])
        return rc, out.getvalue()

    def old_code_writes(self, mark):
        with open(self.old, encoding="utf-8") as f:
            st = json.load(f)
        st["strikes"] = {self.p: mark}
        with open(self.old, "w", encoding="utf-8") as f:
            json.dump(st, f)

    def test_the_old_code_gets_the_state_and_its_later_writes_come_back(self):
        rc, out = self.export()
        self.assertEqual(rc, 0, out)
        with open(self.old, encoding="utf-8") as f:
            self.assertEqual(json.load(f), read_state(self.state))
        imports = []
        real = statedb.import_json
        self.addCleanup(setattr, statedb, "import_json", real)
        statedb.import_json = lambda *a: (imports.append(a), real(*a))
        self.scrub(self.c)
        self.assertEqual(imports, [], "its own export is not read back")
        self.old_code_writes(1)
        self.assertEqual(scrubberd.Scrubber(self.c, clock=self.clock).state.data["strikes"][self.p], 1)
        self.assertEqual(len(imports), 1)
        self.assertTrue(os.path.exists(self.db + ".before-import"), "what the database held is still on disk")

    def test_an_export_never_overwrites_what_the_old_code_wrote(self):
        self.assertEqual(self.export()[0], 0)
        self.old_code_writes(2)
        before = sha(self.old)
        rc, out = self.export()
        self.assertEqual(rc, 1)
        self.assertIn("json_written_since", out)
        self.assertEqual(sha(self.old), before)


if __name__ == "__main__":
    unittest.main()
