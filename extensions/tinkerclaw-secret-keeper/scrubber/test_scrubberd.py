"""Tests for scrubberd.py on scratch stores only. Every secret is invented and carries FAKE; the clock is injected.

Covers: each store class (transcript, log, database, gzip archive), report/off/enforce switches, the uniform 300 s wait,
the kill switch, backup-before-redact, idempotence, the never-touch list, D3 never enforced, canary status, undo.
"""
import gzip
import hashlib
import hashlib
import io
import json
import os
import shutil
import sqlite3
import tarfile
import tempfile
import unittest

import adopt
import redact
import scrubberd
import statedb
import keeperconf
from test_adopt import keypair

KEY1 = "sk-ant-api03-FAKESCRUBONEFAKESCRUBONEFAKE1"
KEY2 = "ghp_" + "FAKESCRUBTWOFAKESCRUBTWOFAKESCRUBTW2"
KEY3 = "sk-ant-api03-FAKESCRUBTHREEFAKESCRUBTHREE3"
D3 = "my password is FAKEpass-Word77"


def msg(text, seq=0):
    return json.dumps({"type": "message", "seq": seq, "message": {"role": "user", "content": [{"type": "text", "text": text}]}})


class Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def read_state(state_dir):
    """The scrubber's state in the old file's shape (turn 28: it is a database now)."""
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, "state.json")
        statedb.export_json(os.path.join(state_dir, "scrubber-state.db"), out)
        with open(out, encoding="utf-8") as f:
            return json.load(f)


class Base(unittest.TestCase):
    classes = {"transcripts": "enforce", "logs": "enforce", "databases": "enforce", "archives": "enforce"}

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-scrubberd-")
        self.keeper_id, keeper_pub = keypair(self.tmp, "keeper")
        self.recovery_id, recovery_pub = keypair(self.tmp, "recovery")
        self.recipients = os.path.join(self.tmp, "recipients.txt")
        with open(self.recipients, "w") as f:
            f.write(keeper_pub + "\n" + recovery_pub + "\n")
        self.stores = os.path.join(self.tmp, "stores")
        os.makedirs(os.path.join(self.stores, "agents", "main", "sessions"))
        os.makedirs(os.path.join(self.stores, "logs"))
        os.makedirs(os.path.join(self.stores, "data"))
        self.spool = os.path.join(self.tmp, "spool")
        self.state = os.path.join(self.tmp, "state")
        self.clock = Clock()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def cfg(self, **over):
        c = {"recipients": self.recipients, "spool": self.spool, "state_dir": self.state,
             "backups_dir": os.path.join(self.tmp, "backups"), "kill_switch": os.path.join(self.tmp, "STOP"), "keeper_socket": os.path.join(self.tmp, "no-keeper.sock"),
             "roots": [self.stores], "classes": dict(self.classes), "databases_enforce": [], "max_seconds": 60}
        c.update(over)
        p = os.path.join(self.tmp, "scrubber.json")
        with open(p, "w") as f:
            json.dump(c, f)
        return keeperconf.load(p)

    def scrub(self, cfg=None, full=False, canaries=None):
        s = scrubberd.Scrubber(cfg or self.cfg(), clock=self.clock, canaries=canaries)
        return s.run_pass(full=full)

    def path(self, *parts):
        return os.path.join(self.stores, *parts)

    def write(self, path, text):
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def read(self, path):
        with open(path, encoding="utf-8") as f:
            return f.read()

    def ledger(self, waiting=False):
        """The ledger rows; without `waiting`, the turn-17 first-sight rows of findings still inside their wait are
        left out (the tests below count redactions)."""
        p = os.path.join(self.state, "ledger.tsv")
        rows = self.read(p).splitlines() if os.path.exists(p) else []
        return rows if waiting else [r for r in rows if not r.endswith("\twaiting")]

    def spool_files(self):
        return sorted(f for f in os.listdir(self.spool) if f.endswith(".age")) if os.path.exists(self.spool) else []


class TestTranscripts(Base):
    def test_waits_300s_then_redacts_and_keeps_length(self):
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("hello") + "\n" + msg("key " + KEY1, 1) + "\n")
        size = os.path.getsize(p)
        self.scrub()
        self.assertIn(KEY1, self.read(p))
        self.clock.t += 299
        self.scrub()
        self.assertIn(KEY1, self.read(p), "redacted before the 300 s wait")
        self.assertEqual(self.spool_files(), [], "adopted before the wait")
        self.clock.t += 2
        res = self.scrub()
        text = self.read(p)
        self.assertNotIn(KEY1, text)
        self.assertIn("[[SECRET:", text)
        self.assertEqual(os.path.getsize(p), size)
        for line in text.splitlines():
            json.loads(line)
        self.assertEqual(res["counts"].get("transcripts.lines_changed"), 1)
        rows = self.ledger()
        self.assertEqual(len(rows), 1)
        self.assertNotIn(KEY1, rows[0])
        self.assertIn("d2-anthropic", rows[0])
        waiting = [r for r in self.ledger(waiting=True) if r.endswith("\twaiting")]
        self.assertEqual(len(waiting), 1, "turn 17: reported at first sight, while it waits")
        self.assertNotIn(KEY1, waiting[0])
        self.assertTrue(rows[0].endswith("\tredacted"))
        hid = rows[0].split("\t")[3][len("[[SECRET:"):-2]
        for ident in (self.keeper_id, self.recovery_id):
            self.assertEqual(adopt.decrypt(os.path.join(self.spool, hid + ".age"), ident), KEY1.encode())

    def test_idempotent_second_pass_changes_nothing(self):
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n")
        self.scrub()
        self.clock.t += 301
        self.scrub()
        h, n_spool, n_ledger = sha(p), len(self.spool_files()), len(self.ledger())
        self.clock.t += 400
        self.scrub()
        self.scrub(full=True)
        self.assertEqual(sha(p), h)
        self.assertEqual(len(self.spool_files()), n_spool)
        self.assertEqual(len(self.ledger()), n_ledger)

    def test_appended_line_waits_its_own_time_and_old_part_is_not_reread(self):
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n")
        self.scrub()
        self.clock.t += 200
        with open(p, "a") as f:
            f.write(msg("second " + KEY2, 1) + "\n")
        self.scrub()
        self.clock.t += 101  # 301 s for KEY1, 101 s for KEY2
        res = self.scrub()
        text = self.read(p)
        self.assertNotIn(KEY1, text)
        self.assertIn(KEY2, text, "the later value did not wait its own 300 s")
        self.clock.t += 200
        self.scrub()
        self.assertNotIn(KEY2, self.read(p))
        self.assertGreaterEqual(res["counts"].get("transcripts.lines_read", 0), 2)

    def test_unchanged_file_is_not_read_again(self):
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("nothing here") + "\n")
        self.scrub()
        res = self.scrub()
        self.assertNotIn("transcripts.files_read", res["counts"])

    def test_d3_is_never_enforced(self):
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg(D3) + "\n")
        self.scrub()
        self.clock.t += 1000
        self.scrub()
        self.assertIn(D3, self.read(p))
        self.assertEqual(self.spool_files(), [])

    def test_partial_last_line_is_left_for_later(self):
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n" + '{"type":"message","text":"' + KEY2)
        self.scrub()
        self.clock.t += 301
        self.scrub()
        text = self.read(p)
        self.assertNotIn(KEY1, text)
        self.assertIn(KEY2, text)


class TestSwitches(Base):
    def test_kill_switch_stops_everything(self):
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n")
        self.scrub()
        self.write(os.path.join(self.tmp, "STOP"), "")
        self.clock.t += 1000
        res = self.scrub()
        self.assertEqual(res["status"], "killed")
        self.assertIn(KEY1, self.read(p))
        os.remove(os.path.join(self.tmp, "STOP"))
        self.scrub()
        self.assertNotIn(KEY1, self.read(p))

    def test_report_mode_changes_nothing_and_logs_would_redact(self):
        cfg = self.cfg(classes={"transcripts": "report", "logs": "report", "databases": "report", "archives": "report"})
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n")
        h = sha(p)
        self.scrub(cfg)
        self.clock.t += 1000
        res = self.scrub(cfg)
        self.assertEqual(sha(p), h)
        self.assertEqual(self.spool_files(), [])
        rows = self.ledger()
        self.assertEqual(len(rows), 1, "a finding is reported once, not once per pass")
        self.assertTrue(rows[0].endswith("\twould_redact"))
        self.assertIn("\t-\t", rows[0])
        self.assertNotIn(KEY1, "".join(rows))
        self.assertNotIn("transcripts.lines_changed", res["counts"])

    def test_off_reads_nothing(self):
        cfg = self.cfg(classes={"transcripts": "off", "logs": "off", "databases": "off", "archives": "off", "forensics": "off"})  # turn 22: forensics defaults to report
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n")
        self.clock.t += 1000
        res = self.scrub(cfg)
        self.assertEqual(res["counts"], {})
        self.assertEqual(self.ledger(), [])

    def test_enforce_without_keeper_is_report(self):
        cfg = self.cfg(recipients=os.path.join(self.tmp, "missing.txt"))
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n")
        self.clock.t += 1000
        res = self.scrub(cfg)
        self.assertIn(KEY1, self.read(p))
        self.assertGreater(res["counts"].get("enforce_without_keeper", 0), 0)

    def test_never_touch_list(self):
        os.makedirs(self.path("data", ".git"))
        for rel in (("data", ".git", "x.log"), ("data", "creds.env"), ("data", "whatsmeow.log"), ("logs", "deploy.key")):
            self.write(self.path(*rel), "line " + KEY1 + "\n")
        self.scrub()
        self.clock.t += 1000
        self.scrub()
        for rel in (("data", ".git", "x.log"), ("data", "creds.env"), ("data", "whatsmeow.log"), ("logs", "deploy.key")):
            self.assertIn(KEY1, self.read(self.path(*rel)), rel)
        self.assertTrue(keeperconf.excluded(self.cfg(), os.path.join(self.spool, "records.jsonl")))
        self.assertTrue(keeperconf.excluded(self.cfg(), os.path.join(self.state, "ledger.tsv")))


class TestProgressSurvivesAKill(Base):
    def test_state_is_saved_during_a_long_pass(self):
        for i in range(3):
            self.write(self.path("agents", "main", "sessions", "s%d.jsonl" % i), msg("nothing %d" % i) + "\n")
        ticks = iter(range(0, 1000, 10))  # every call to the monotonic clock moves 10 s
        s = scrubberd.Scrubber(self.cfg(), clock=self.clock, monotonic=lambda: next(ticks))
        saved = []
        orig = s.state.save
        s.state.save = lambda: (saved.append(len(s.state.data["files"])), orig())
        s.run_pass()
        self.assertGreaterEqual(len(saved), 2, "the state was saved only once, at the end")
        self.assertLess(saved[0], 3, "the first save came only after every file")


class TestLogs(Base):
    def test_text_log_line(self):
        p = self.path("logs", "gateway.log")
        self.write(p, "2026-11-28 boot\n2026-11-28 header Authorization: Bearer " + KEY1 + " end\n")
        size = os.path.getsize(p)
        self.scrub()
        self.clock.t += 301
        self.scrub()
        text = self.read(p)
        self.assertNotIn(KEY1, text)
        self.assertEqual(os.path.getsize(p), size)


class TestDatabases(Base):
    def make_db(self, name="mem.sqlite"):
        p = self.path("data", name)
        con = sqlite3.connect(p)
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)")
        con.executemany("INSERT INTO notes(body) VALUES (?)", [("plain row",), ("token " + KEY1,), ("other " + KEY2,)])
        con.commit()
        con.close()
        return p

    def cells(self, p):
        con = sqlite3.connect(p)
        try:
            return [r[0] for r in con.execute("SELECT body FROM notes ORDER BY id")]
        finally:
            con.close()

    def memory_db(self, projection="id TEXT PRIMARY KEY, embedding FLOAT[384]", backing=True):
        # Reproduce sqlite_master on a reader without vec0. Only this temporary test DB gets a synthetic schema.
        p = self.path("data", "memory.sqlite")
        con = sqlite3.connect(p)
        with con:
            con.execute("PRAGMA writable_schema=ON")
            con.execute("INSERT INTO sqlite_master(type,name,tbl_name,rootpage,sql) VALUES('table','chunks_vec','chunks_vec',0,?)",
                        ("CREATE VIRTUAL TABLE chunks_vec USING vec0(" + projection + ")",))
            con.execute("PRAGMA writable_schema=OFF")
            if backing:
                con.execute("CREATE TABLE chunks_vec_rowids(rowid INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, "
                            "chunk_id INTEGER, chunk_offset INTEGER)")
                con.execute("INSERT INTO chunks_vec_rowids(id) VALUES (?)", (KEY1,))
            con.execute("CREATE TABLE after_index(body TEXT)")
            con.execute("INSERT INTO after_index VALUES (?)", (KEY2,))
        con.close()
        return p

    def test_memory_vector_projection_uses_backing_ids_read_only(self):
        p = self.memory_db()
        before = sha(p)
        res = self.scrub()
        self.assertEqual(res["status"], "complete")
        self.assertEqual(res["counts"]["databases.vec0_ids_via_backing_table"], 1)
        self.assertEqual(sha(p), before)
        self.assertEqual(len(self.ledger()), 2)
        self.assertTrue(any("#chunks_vec_rowids.id@" in line for line in self.ledger()))
        self.assertTrue(any("#after_index.body@" in line for line in self.ledger()))
        self.assertNotIn(KEY1, "".join(self.ledger()))
        self.assertEqual(self.scrub()["status"], "complete")
        self.assertEqual(len(self.ledger()), 2)
        con = sqlite3.connect(p)
        with con:
            con.execute("INSERT INTO chunks_vec_rowids(id) VALUES (?)", (KEY2,))
        con.close()
        self.assertEqual(self.scrub()["status"], "complete")
        self.assertEqual(len(self.ledger()), 3)
        self.assertIn("#chunks_vec_rowids.id@2", self.ledger()[-1])

    def test_nonpositive_vector_ids_stay_due(self):
        p = self.memory_db()
        con = sqlite3.connect(p)
        with con:
            con.execute("INSERT INTO chunks_vec_rowids(rowid,id) VALUES (0,?)", (KEY2,))
        self.assertEqual(self.scrub()["status"], "incomplete")
        with con:
            con.execute("UPDATE chunks_vec_rowids SET rowid=2 WHERE rowid=0")
            con.execute("CREATE TABLE chunks_vec_vector_chunks00(rowid PRIMARY KEY, vectors BLOB NOT NULL)")
            con.execute("INSERT INTO chunks_vec_vector_chunks00 VALUES (-1, ?)", (KEY1,))
        con.close()
        self.assertEqual(self.scrub()["status"], "incomplete")
        self.assertIn(p, read_state(self.state)["due"])

    def test_vector_blob_column_still_reports_text(self):
        p = self.memory_db()
        con = sqlite3.connect(p)
        with con:
            con.execute("CREATE TABLE chunks_vec_vector_chunks00(rowid PRIMARY KEY, vectors BLOB NOT NULL)")
            con.execute("INSERT INTO chunks_vec_vector_chunks00 VALUES (1, zeroblob(1048576))")
            con.execute("INSERT INTO chunks_vec_vector_chunks00 VALUES (2, ?)", (KEY1,))
        con.close()
        before = sha(p)
        self.assertEqual(self.scrub()["status"], "complete")
        self.assertTrue(any("#chunks_vec_vector_chunks00.vectors@2" in line for line in self.ledger()))
        self.assertEqual(before, sha(p))

    def test_unknown_vector_projection_stays_due(self):
        p = self.memory_db(projection="id TEXT PRIMARY KEY, embedding FLOAT[384], +extra TEXT")
        res = self.scrub()
        self.assertEqual(res["status"], "incomplete")
        self.assertIn(p, read_state(self.state)["due"])
        self.assertIn("errors.databases.OperationalError", res["counts"])
        self.assertNotIn("stopped_at_deadline", res["counts"])

    def test_vector_projection_without_backing_stays_due(self):
        p = self.memory_db(backing=False)
        self.assertEqual(self.scrub()["status"], "incomplete")
        self.assertIn(p, read_state(self.state)["due"])

    def test_not_listed_database_stays_report(self):
        p = self.make_db()
        self.scrub()
        self.clock.t += 1000
        self.scrub()
        self.assertIn("token " + KEY1, self.cells(p))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "backups")))

    def test_backup_first_then_redact(self):
        p = self.make_db()
        cfg = self.cfg(databases_enforce=[p])
        self.scrub(cfg)
        self.clock.t += 301
        res = self.scrub(cfg)
        cells = self.cells(p)
        self.assertEqual(cells[0], "plain row")
        self.assertNotIn(KEY1, " ".join(cells))
        self.assertNotIn(KEY2, " ".join(cells))
        self.assertEqual(res["counts"].get("databases.cells_updated"), 2)
        self.assertEqual(res["counts"].get("databases.old_in_wal"), 0)
        self.assertEqual(res["counts"].get("databases.old_in_main"), 0)
        st = read_state(self.state)
        self.assertIn(p, st["backups"])
        self.assertTrue(st["backups"][p]["file"].endswith(".age"), "a clean, complete pass seals the backup")
        self.assertEqual(self.backup_rows(st["backups"][p]["file"]), 3, "the sealed backup is a full copy")

    def backup_rows(self, sealed):
        """Decrypt a sealed backup with the scratch keeper key into a temp file; return its row count of notes."""
        out = os.path.join(self.tmp, "opened.sqlite")
        with open(out, "wb") as f:
            f.write(adopt.decrypt(sealed, self.keeper_id))
        con = sqlite3.connect(out)
        try:
            return len(con.execute("SELECT * FROM notes").fetchall())
        finally:
            con.close()
            os.remove(out)

    def test_backup_stays_plain_while_findings_wait_then_is_sealed(self):
        p = self.make_db()
        cfg = self.cfg(databases_enforce=[p])
        self.scrub(cfg)  # first sight: the backup is made, the findings wait 300 s
        st = read_state(self.state)
        plain = st["backups"][p]["file"]
        self.assertTrue(plain.endswith(".sqlite") and os.path.exists(plain), "the plain backup is the rollback until then")
        self.assertFalse(os.path.exists(plain + ".age"))
        self.clock.t += 301
        res = self.scrub(cfg)
        self.assertEqual(res["counts"].get("databases.backups_sealed"), 1)
        self.assertFalse(os.path.exists(plain), "the plain copy is removed once sealed")
        sealed = plain + ".age"
        self.assertEqual(os.stat(sealed).st_mode & 0o777, 0o600)
        with open(sealed, "rb") as f:
            self.assertTrue(f.read(21).startswith(b"age-encryption.org/v1"))
        self.assertEqual(adopt.decrypt(sealed, self.recovery_id)[:16], b"SQLite format 3\x00", "the recovery key opens it too")
        self.assertEqual(self.backup_rows(sealed), 3)
        st = read_state(self.state)
        self.assertTrue(st["backups"][p]["plain_removed"])
        self.clock.t += 301
        self.scrub(cfg, full=True)  # sealing happens once
        self.assertEqual(len([f for f in os.listdir(os.path.join(self.tmp, "backups"))]), 1)

    def test_failed_integrity_check_keeps_the_plain_backup(self):
        p = self.make_db()
        cfg = self.cfg(databases_enforce=[p])
        real = redact.Redactor._post_checks

        def broken(self_, con, path):
            real(self_, con, path)
            self_.stats.update(integrity_main_ok=0, integrity_ok=0)

        redact.Redactor._post_checks = broken
        try:
            self.scrub(cfg)
            self.clock.t += 301
            res = self.scrub(cfg)
        finally:
            redact.Redactor._post_checks = real
        st = read_state(self.state)
        plain = st["backups"][p]["file"]
        self.assertTrue(plain.endswith(".sqlite") and os.path.exists(plain), "plain backup must remain")
        self.assertFalse(os.path.exists(plain + ".age"), "nothing encrypted")
        self.assertNotIn("sealed", st["backups"][p])
        self.assertEqual(res["counts"].get("databases.backup_kept_plain_integrity_not_ok"), 1)

    def test_incomplete_pass_does_not_seal(self):
        p = self.make_db()
        cfg = self.cfg(databases_enforce=[p])
        self.scrub(cfg)
        self.clock.t += 301
        ticks = iter([0] * 3 + list(range(1000, 100000, 1000)))  # the deadline passes before the database is finished
        s = scrubberd.Scrubber(cfg, clock=self.clock, monotonic=lambda: next(ticks))
        s.run_pass()
        st = read_state(self.state)
        self.assertFalse(st["backups"][p]["file"].endswith(".age"))
        self.assertTrue(os.path.exists(st["backups"][p]["file"]))

    def test_no_backup_no_redaction(self):
        p = self.make_db()
        bdir = os.path.join(self.tmp, "backups")
        self.write(bdir, "a file where the backup folder should be")
        cfg = self.cfg(databases_enforce=[p])
        self.scrub(cfg)
        self.clock.t += 1000
        res = self.scrub(cfg)
        self.assertIn("token " + KEY1, self.cells(p))
        self.assertTrue(any(k.startswith("errors.databases") for k in res["counts"]), res["counts"])

    def test_new_rows_only_after_watermark_and_idempotent(self):
        p = self.make_db()
        cfg = self.cfg(databases_enforce=[p])
        self.scrub(cfg)
        self.clock.t += 301
        self.scrub(cfg)
        con = sqlite3.connect(p)
        con.execute("INSERT INTO notes(body) VALUES (?)", ("late " + KEY3,))
        con.commit()
        con.close()
        res = self.scrub(cfg)
        self.assertIn("late " + KEY3, self.cells(p), "the new row did not wait")
        self.clock.t += 301
        res = self.scrub(cfg)
        self.assertEqual(res["counts"].get("databases.cells_updated"), 1)
        self.assertNotIn(KEY3, " ".join(self.cells(p)))
        before = sha(p)
        n = len(self.spool_files())
        self.clock.t += 301
        self.scrub(cfg, full=True)
        self.assertEqual(sha(p), before)
        self.assertEqual(len(self.spool_files()), n)


class TestArchives(Base):
    def make_gz(self, name, text, age=1000):
        p = self.path("logs", name)
        with gzip.open(p, "wb") as f:
            f.write(text.encode())
        t = self.clock.t - age
        os.utime(p, (t, t))
        return p

    def test_closed_archive_rewritten_whole_and_undo(self):
        p = self.make_gz("old.jsonl.gz", msg("a " + KEY1) + "\n" + msg("b", 1) + "\n")
        original = open(p, "rb").read()
        self.scrub()
        self.clock.t += 301
        res = self.scrub()
        self.assertEqual(res["counts"].get("archives.rewritten"), 1)
        text = gzip.open(p).read().decode()
        self.assertNotIn(KEY1, text)
        for line in text.splitlines():
            json.loads(line)
        hid = self.ledger()[0].split("\t")[3][len("[[SECRET:"):-2]
        status = redact.undo(self.spool, hid, self.keeper_id)
        self.assertEqual(status, "restored")
        self.assertEqual(open(p, "rb").read(), original)

    def test_recent_archive_waits(self):
        p = self.make_gz("new.log.gz", "x " + KEY1 + "\n", age=10)
        self.clock.t += 301  # the finding would be due, but the file changed 311 s ago -> also fine; make it younger
        os.utime(p, (self.clock.t - 5, self.clock.t - 5))
        res = self.scrub()
        self.assertIn(KEY1, gzip.open(p).read().decode())
        self.assertEqual(res["counts"].get("archives.deferred.still_written"), 1)

    def test_tar_archive_reported_not_rewritten(self):
        p = self.path("logs", "bundle.tar.gz")
        data = ("x " + KEY1 + "\n").encode()
        with tarfile.open(p, "w:gz") as tf:
            info = tarfile.TarInfo("a.log")
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        t = self.clock.t - 1000
        os.utime(p, (t, t))
        h = sha(p)
        first = self.scrub()
        self.clock.t += 301
        self.scrub()
        self.assertEqual(sha(p), h)
        self.assertEqual(first["counts"].get("archives.tar_reported"), 1)


class TestCcAnatomyIndex(Base):
    """Turn 06: a rewritten cc-forensics archive keeps cc-anatomy.db's source_sha256 equal to what the archive holds."""

    def setUp(self):
        super().setUp()
        real = os.path.expanduser("~/.openclaw/cc-forensics/cc-anatomy.db")
        schema = None
        if os.path.exists(real):  # the live table's own CREATE statement, read-only (schema text only)
            c = sqlite3.connect("file:%s?mode=ro" % real, uri=True)
            row = c.execute("SELECT sql FROM sqlite_master WHERE name = 'cc_sessions'").fetchone()
            c.close()
            schema = row[0] if row else None
        self.schema = schema or ("CREATE TABLE cc_sessions (session_id TEXT PRIMARY KEY, project TEXT, first_ts_ms INTEGER, "
                                 "last_ts_ms INTEGER, record_count INTEGER, source_bytes INTEGER, source_sha256 TEXT, "
                                 "archive_path TEXT, archived_at TEXT, source_mtime_ns INTEGER)")
        self.cc = os.path.join(self.stores, "cc-forensics")
        os.makedirs(os.path.join(self.cc, "transcripts"))
        self.db = os.path.join(self.cc, "cc-anatomy.db")

    def make(self, sid, raw, row_sha=None):
        p = os.path.join(self.cc, "transcripts", sid + ".jsonl.gz")
        with gzip.open(p, "wb") as f:
            f.write(raw)
        t = self.clock.t - 1000
        os.utime(p, (t, t))
        con = sqlite3.connect(self.db)
        con.execute(self.schema)
        con.execute("INSERT INTO cc_sessions(session_id, source_bytes, source_mtime_ns, source_sha256, archive_path) VALUES (?,?,?,?,?)",
                    (sid, 4242, 777, row_sha or hashlib.sha256(raw).hexdigest(), p))
        con.commit()
        con.close()
        return p

    def row(self, sid):
        con = sqlite3.connect(self.db)
        try:
            return con.execute("SELECT source_sha256, source_bytes, source_mtime_ns FROM cc_sessions WHERE session_id = ?", (sid,)).fetchone()
        finally:
            con.close()

    def test_rewrite_updates_the_hash_and_undo_puts_it_back(self):
        raw = (msg("a " + KEY1) + "\n" + msg("b", 1) + "\n").encode()
        p = self.make("3f1c0d2e-aaaa-bbbb-cccc-000000000001", raw)
        self.scrub()
        self.clock.t += 301
        res = self.scrub()
        self.assertEqual(res["counts"].get("archives.rewritten"), 1)
        self.assertEqual(res["counts"].get("archives.archive_index_updated"), 1)
        new_raw = gzip.open(p).read()
        self.assertNotIn(KEY1.encode(), new_raw)
        sha, nbytes, mtime = self.row("3f1c0d2e-aaaa-bbbb-cccc-000000000001")
        self.assertEqual(sha, hashlib.sha256(new_raw).hexdigest(), "the index holds the hash of what the archive holds")
        self.assertEqual((nbytes, mtime), (4242, 777), "the live source's fast-path fields are not touched")
        hid = self.ledger()[0].split("\t")[3][len("[[SECRET:"):-2]
        self.assertEqual(redact.undo(self.spool, hid, self.keeper_id), "restored")
        self.assertEqual(self.row("3f1c0d2e-aaaa-bbbb-cccc-000000000001")[0], hashlib.sha256(raw).hexdigest())

    def test_a_row_for_other_bytes_is_left_alone(self):
        raw = (msg("a " + KEY1) + "\n").encode()
        self.make("3f1c0d2e-aaaa-bbbb-cccc-000000000002", raw, row_sha="0" * 64)
        self.scrub()
        self.clock.t += 301
        res = self.scrub()
        self.assertEqual(res["counts"].get("archives.archive_index_no_matching_row"), 1)
        self.assertEqual(self.row("3f1c0d2e-aaaa-bbbb-cccc-000000000002")[0], "0" * 64)

    def test_an_archive_outside_cc_forensics_does_not_touch_any_index(self):
        self.assertEqual(redact.cc_anatomy_update(os.path.join(self.stores, "logs", "x.jsonl.gz"), b"a", b"b"), "not_cc_archive")


class TestCanaryStatus(Base):
    def test_canary_digest_gets_canary_status(self):
        import safeout
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n")
        canaries = {safeout.value_digest(KEY1)}
        self.scrub(canaries=canaries)
        self.clock.t += 301
        self.scrub(canaries=canaries)
        recs = redact.read_records(os.path.join(self.spool, "records.jsonl"))
        adoption = [r for r in recs if r["kind"] == "adoption"]
        self.assertEqual(adoption[0]["status"], "canary")
        self.assertEqual(adoption[0]["needs_rotation"], "no")


class TestCli(Base):
    def test_pass_prints_counters_only(self):
        import contextlib
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n")
        cfgp = os.path.join(self.tmp, "cli.json")
        self.cfg()  # writes scrubber.json
        shutil.copy(os.path.join(self.tmp, "scrubber.json"), cfgp)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = scrubberd.main(["pass", "--config", cfgp])
            rc2 = scrubberd.main(["status", "--config", cfgp])
        self.assertEqual((rc, rc2), (0, 0))
        self.assertNotIn(KEY1, buf.getvalue())
        self.assertIn("pass status=complete", buf.getvalue())

    def test_check_lines_after_redaction(self):
        import contextlib
        p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(p, msg("key " + KEY1) + "\n" + msg("ok", 1) + "\n")
        self.scrub()
        self.clock.t += 301
        self.scrub()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = scrubberd.main(["check-lines", "--config", os.path.join(self.tmp, "scrubber.json")])
        self.assertEqual(rc, 0, buf.getvalue())
        self.assertIn("check_lines count=1 kind=files", buf.getvalue())
        self.assertIn("check_lines count=0 kind=not_parsing", buf.getvalue())
        with open(p, "a") as f:
            f.write("{broken\n")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(scrubberd.main(["check-lines", "--config", os.path.join(self.tmp, "scrubber.json")]), 1)


if __name__ == "__main__":
    unittest.main()
