"""Dry-run tests of install/keeper-bootstrap.sh and install/keeper-undo.sh in a scratch root (--root). No root needed.

FAKE values only. The undo test runs the real scrubber against a scratch store with the keys the bootstrap made.
"""
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
import unittest

import keeperconf
import scrubberd
from test_scrubberd import read_state

HERE = os.path.dirname(os.path.abspath(__file__))
INSTALL = os.path.join(os.path.dirname(HERE), "install")
AGE_DIR = os.path.dirname(os.environ.get("AGE_BIN") or os.path.expanduser("~/.local/bin/age"))
KEY = "sk-ant-api03-FAKEUNDOFAKEUNDOFAKEUNDOFAKE1"


def run(*args):
    return subprocess.run(["bash"] + list(args), capture_output=True, text=True)


def sha(p):
    with open(p, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


class TestBootstrap(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="keeper-root-")
        self.lib = os.path.join(self.root, "var", "lib", "keeper")
        self.rcpt = os.path.join(self.root, "etc", "keeper", "recipients.txt")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def boot(self):
        return run(os.path.join(INSTALL, "keeper-bootstrap.sh"), "--root", self.root, "--age-dir", AGE_DIR)

    def mode(self, p):
        return stat.S_IMODE(os.stat(p).st_mode)

    def test_layout_and_self_check(self):
        r = self.boot()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.mode(self.lib), 0o711)
        self.assertEqual(self.mode(os.path.join(self.lib, "spool")), 0o700)
        self.assertEqual(self.mode(os.path.join(self.lib, "keeper.key")), 0o600)
        self.assertEqual(self.mode(os.path.join(self.lib, "RECOVERY-KEY-PRINT-AND-DELETE.txt")), 0o600)
        self.assertEqual(self.mode(self.rcpt), 0o644)
        keys = [line for line in open(self.rcpt).read().split("\n") if line]
        self.assertEqual(len(keys), 2)
        self.assertNotEqual(keys[0], keys[1])
        self.assertTrue(all(k.startswith("age1") for k in keys))
        self.assertNotIn("AGE-SECRET-KEY", r.stdout + r.stderr, "a private key reached the output")

    def test_idempotent_never_overwrites(self):
        self.assertEqual(self.boot().returncode, 0)
        h = (sha(os.path.join(self.lib, "keeper.key")), sha(self.rcpt))
        r = self.boot()
        self.assertEqual(r.returncode, 0)
        self.assertIn("already set up", r.stdout)
        self.assertEqual((sha(os.path.join(self.lib, "keeper.key")), sha(self.rcpt)), h)

    def test_partial_state_is_refused(self):
        self.assertEqual(self.boot().returncode, 0)
        h = sha(os.path.join(self.lib, "keeper.key"))
        os.remove(self.rcpt)
        r = self.boot()
        self.assertEqual(r.returncode, 3)
        self.assertEqual(sha(os.path.join(self.lib, "keeper.key")), h)
        self.assertFalse(os.path.exists(self.rcpt))

    def test_not_root_without_root_flag_is_refused(self):
        if os.geteuid() == 0:
            self.skipTest("running as root")
        r = run(os.path.join(INSTALL, "keeper-bootstrap.sh"), "--age-dir", AGE_DIR)
        self.assertEqual(r.returncode, 3)

    def test_scrub_then_undo_round_trip(self):
        self.assertEqual(self.boot().returncode, 0)
        tmp = tempfile.mkdtemp(prefix="keeper-undo-", dir=self.root)
        stores = os.path.join(tmp, "stores", "agents", "main", "sessions")
        os.makedirs(stores)
        p = os.path.join(stores, "s.jsonl")
        line = json.dumps({"type": "message", "message": {"role": "user", "content": "k " + KEY}})
        with open(p, "w") as f:
            f.write(line + "\n")
        original = open(p, "rb").read()
        cfgp = os.path.join(tmp, "c.json")
        with open(cfgp, "w") as f:
            json.dump({"recipients": self.rcpt, "spool": os.path.join(self.lib, "spool"), "state_dir": os.path.join(tmp, "state"),
                       "backups_dir": os.path.join(tmp, "b"), "kill_switch": os.path.join(tmp, "STOP"), "keeper_socket": os.path.join(tmp, "no-keeper.sock"),
                       "roots": [os.path.join(tmp, "stores")], "classes": {"transcripts": "enforce"}}, f)
        clock = [1_800_000_000.0]
        s = scrubberd.Scrubber(keeperconf.load(cfgp), clock=lambda: clock[0])
        s.run_pass()
        clock[0] += 301
        s = scrubberd.Scrubber(keeperconf.load(cfgp), clock=lambda: clock[0])
        s.run_pass()
        self.assertNotIn(KEY, open(p).read())
        # turn 17: a `waiting` row comes first (reported at first sight); the redaction row is the one with the handle
        row = [r for r in open(os.path.join(tmp, "state", "ledger.tsv")).read().splitlines() if r.endswith("\tredacted")][0].split("\t")
        handle = row[3]
        r = run(os.path.join(INSTALL, "keeper-undo.sh"), handle, "--root", self.root, "--redact", os.path.join(HERE, "redact.py"),
                "--age-dir", AGE_DIR)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn(KEY, r.stdout + r.stderr, "the restored value reached the output")
        self.assertEqual(open(p, "rb").read(), original)
        r = run(os.path.join(INSTALL, "keeper-undo.sh"), handle, "--root", self.root, "--redact", os.path.join(HERE, "redact.py"),
                "--age-dir", AGE_DIR)
        self.assertEqual(r.returncode, 5, "a second undo must see the store changed and write nothing")
        r = run(os.path.join(INSTALL, "keeper-undo.sh"), "[[SECRET:aaaaaaaa]]", "--root", self.root, "--redact", os.path.join(HERE, "redact.py"),
                "--age-dir", AGE_DIR)
        self.assertEqual(r.returncode, 4)

    def test_restore_db_from_plain_then_from_sealed_backup(self):
        import sqlite3
        self.assertEqual(self.boot().returncode, 0)
        tmp = tempfile.mkdtemp(prefix="keeper-restore-", dir=self.root)
        data = os.path.join(tmp, "stores", "data")
        os.makedirs(data)
        db = os.path.join(data, "notes.sqlite")
        con = sqlite3.connect(db)
        con.execute("CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)")
        con.executemany("INSERT INTO notes(body) VALUES (?)", [("plain",), ("k " + KEY,)])
        con.commit()
        con.close()
        cfgp = os.path.join(tmp, "c.json")
        state_dir = os.path.join(tmp, "state")
        with open(cfgp, "w") as f:
            json.dump({"recipients": self.rcpt, "spool": os.path.join(self.lib, "spool"), "state_dir": state_dir,
                       "backups_dir": os.path.join(tmp, "b"), "kill_switch": os.path.join(tmp, "STOP"), "keeper_socket": os.path.join(tmp, "no-keeper.sock"),
                       "roots": [os.path.join(tmp, "stores")], "classes": {"databases": "enforce"}, "databases_enforce": [db]}, f)
        clock = [1_800_000_000.0]
        state = os.path.join(state_dir, "scrubber-state.db")

        def restore():
            return run(os.path.join(INSTALL, "keeper-undo.sh"), "--restore-db", db, "--state", state, "--root", self.root, "--age-dir", AGE_DIR)

        def rows(p):
            c = sqlite3.connect(p)
            try:
                return [r[0] for r in c.execute("SELECT body FROM notes ORDER BY id")]
            finally:
                c.close()

        scrubberd.Scrubber(keeperconf.load(cfgp), clock=lambda: clock[0]).run_pass()  # backup made, finding waits
        r = restore()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn(KEY, r.stdout + r.stderr)
        first = [x for x in os.listdir(data) if ".keeper-restore-" in x]
        self.assertEqual(len(first), 1)
        self.assertEqual(rows(os.path.join(data, first[0])), ["plain", "k " + KEY])
        os.remove(os.path.join(data, first[0]))
        clock[0] += 301
        scrubberd.Scrubber(keeperconf.load(cfgp), clock=lambda: clock[0]).run_pass()  # redacts, then seals the backup
        st = read_state(state_dir)
        self.assertTrue(st["backups"][db]["file"].endswith(".age"))
        live_before = sha(db)
        import time as _t
        _t.sleep(1.1)  # the restore file name carries a UTC second
        r = restore()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("quick_check ok", r.stdout)
        got = [x for x in os.listdir(data) if ".keeper-restore-" in x]
        self.assertEqual(len(got), 1)
        restored = os.path.join(data, got[0])
        self.assertEqual(rows(restored), ["plain", "k " + KEY], "the sealed backup restores the full original")
        self.assertEqual(stat.S_IMODE(os.stat(restored).st_mode), 0o600)
        self.assertEqual(sha(db), live_before, "the live database is never replaced by the script")
        self.assertNotIn(KEY, " ".join(rows(db)))
        r = run(os.path.join(INSTALL, "keeper-undo.sh"), "--restore-db", os.path.join(data, "other.sqlite"), "--state", state, "--root", self.root, "--age-dir", AGE_DIR)
        self.assertEqual(r.returncode, 4)


if __name__ == "__main__":
    unittest.main()
