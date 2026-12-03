"""Tests for redact.py on scratch stores: JSONL lines, undo, and the spikes S1 (a live appender) and S5 (a live SQLite writer).

Every secret is invented and carries FAKE. The engine only ever runs on files made in a temp folder here.
"""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest

import adopt
import redact
import safeout
from test_adopt import keypair

HERE = os.path.dirname(os.path.abspath(__file__))
HAS_FTS5 = True
try:
    sqlite3.connect(":memory:").execute("CREATE VIRTUAL TABLE t USING fts5(x)")
except sqlite3.OperationalError:
    HAS_FTS5 = False


def needs_fts5(fn):
    """Turn 09: a proof must not skip without saying so. No FTS5 FAILS the test unless KEEPER_ALLOW_SKIP=1."""
    if HAS_FTS5:
        return fn
    if os.environ.get("KEEPER_ALLOW_SKIP") == "1":
        return unittest.skip("this sqlite has no FTS5 (KEEPER_ALLOW_SKIP=1)")(fn)

    def missing(self):
        self.fail("this sqlite has no FTS5, so the proof cannot run; set KEEPER_ALLOW_SKIP=1 to skip on purpose")

    missing.__name__ = fn.__name__
    return missing

PLAIN = "sk-ant-api03-FAKEPLAINFAKEPLAINFAKEPLAIN"
QUOTED = "sk-ant-api03-FAKEQUOTEDFAKEQUOTEDFAKEQUO"
B64 = "sk-ant-api03-FAKEBLOBFAKEBLOBFAKEBLOBFAKEB"
UNI = "ghp_" + "FAKEUNICODEFAKEUNICODEFAKEUNICODE0000"
SHORT = "FAKEshort99"
PEM_BODY = "FAKEPEMFAKEPEMFAKEPEMFAKEPEMFAKEPEMFAKEPEMFAKEPEMFAKEPEMFAKEPEMFAKEPEM"
PEM = "-----BEGIN PRIVATE KEY-----\n" + PEM_BODY + "\n" + PEM_BODY + "\n-----END PRIVATE KEY-----"


def msg(text, seq=0):
    return {"type": "message", "seq": seq, "message": {"role": "user", "content": [{"type": "text", "text": text}]}}


def make_keys(tmp):
    keeper_id, keeper_pub = keypair(tmp, "keeper")
    recovery_id, recovery_pub = keypair(tmp, "recovery")
    third_id, _ = keypair(tmp, "third")
    rec = os.path.join(tmp, "recipients.txt")
    with open(rec, "w") as f:
        f.write(keeper_pub + "\n" + recovery_pub + "\n")
    return keeper_id, recovery_id, third_id, rec


def sha(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-redact-")
        self.keeper_id, self.recovery_id, self.third_id, self.recipients = make_keys(self.tmp)
        self.spool = os.path.join(self.tmp, "spool")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def redactor(self, identity="keeper", classes=("D2", "D3")):
        ident = {"keeper": self.keeper_id, "third": self.third_id, None: None}[identity]
        return redact.Redactor(adopt.Adopter(self.spool, self.recipients, identity=ident), classes=classes, store="scratch")

    def all_files_text(self):
        blobs = []
        for dirpath, _, files in os.walk(self.tmp):
            for n in files:
                if not n.endswith(".key"):
                    blobs.append(open(os.path.join(dirpath, n), "rb").read())
        return b"\n".join(blobs)


class JsonlTest(Base):
    def build(self):
        path = os.path.join(self.tmp, "t.jsonl")
        lines = [
            json.dumps(msg("here is a key " + PLAIN, 1)),
            json.dumps(msg('say "%s" now' % QUOTED, 2)),
            json.dumps(msg("QUJDREVGR0g//" + B64 + "//SElKS0xNTg==", 3)),
            json.dumps(msg("café ☕ " + UNI, 4), ensure_ascii=False),
            json.dumps(msg("café ☕ " + UNI.replace("0000", "1111"), 5)),  # ASCII-escaped on disk
            json.dumps(msg("password: " + SHORT, 6)),
            json.dumps(msg("a clean line with nothing in it at all", 7)),
            json.dumps(msg("the pem " + PEM, 8)),
        ]
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write("\n".join(lines[:-1]) + "\n")
            f.write(lines[-1] + "\r\n")  # a CRLF terminator
        return path

    def test_plain_quoted_base64_unicode_short_and_pem_canaries(self):
        path = self.build()
        before = open(path, "rb").read()
        lines_before = before.split(b"\n")
        r = self.redactor()
        r.redact_jsonl(path)
        after = open(path, "rb").read()
        self.assertEqual(len(after), len(before))  # the file size did not change
        lines_after = after.split(b"\n")
        self.assertEqual([len(x) for x in lines_after], [len(x) for x in lines_before])  # nor any line
        for raw in after.split(b"\n"):
            if raw.strip():
                json.loads(raw)  # every line still parses
        for plant in (PLAIN, QUOTED, B64, UNI, UNI.replace("0000", "1111"), SHORT, PEM_BODY):
            self.assertNotIn(plant.encode(), after)
        self.assertIn(b"[[SECRET:", after)
        self.assertIn(b"###########", after)  # the 11-character value is filled with # of its own length
        self.assertEqual(lines_after[6], lines_before[6])  # the clean line is byte for byte the same
        self.assertEqual(r.stats["lines_changed"], 7)
        self.assertEqual(r.deferred, {})
        # each long value opens in the spool, with the keeper key and the recovery key
        recs = [json.loads(l) for l in open(os.path.join(self.spool, "records.jsonl"))]
        adoptions = [x for x in recs if x["kind"] == "adoption"]
        self.assertEqual(len(adoptions), 7)  # seven lines, one secret each (the PEM block is one value)
        values = {adopt.decrypt(os.path.join(self.spool, x["handle"] + ".age"), self.recovery_id).decode() for x in adoptions}
        self.assertIn(PLAIN, values)
        self.assertIn(QUOTED, values)
        self.assertIn(B64, values)
        self.assertIn(SHORT, values)

    def test_undo_restores_the_file_byte_for_byte(self):
        path = self.build()
        original = open(path, "rb").read()
        r = self.redactor()
        r.redact_jsonl(path)
        self.assertNotEqual(open(path, "rb").read(), original)
        recs = [json.loads(l) for l in open(os.path.join(self.spool, "records.jsonl"))]
        first_per_object = {}
        for x in recs:
            if x["kind"] == "line":
                first_per_object.setdefault(x["object"], x["handle"])
        for hid in first_per_object.values():
            self.assertEqual(redact.undo(self.spool, hid, self.keeper_id), "restored")
        self.assertEqual(open(path, "rb").read(), original)

    def test_undo_refuses_when_the_line_changed_after_redaction(self):
        path = self.build()
        self.redactor().redact_jsonl(path)
        recs = [json.loads(l) for l in open(os.path.join(self.spool, "records.jsonl"))]
        hid = next(x["handle"] for x in recs if x["kind"] == "line")
        off = next(x["offset"] for x in recs if x["kind"] == "line")
        with open(path, "r+b") as f:
            f.seek(off + 2)
            f.write(b"Z")  # someone edits the redacted line
        self.assertEqual(redact.undo(self.spool, hid, self.keeper_id), "file_changed_since_redaction")
        self.assertEqual(redact.undo(self.spool, "zzzzzzzz", self.keeper_id), "no_record")

    def test_the_order_is_adopt_then_verify_then_redact_a_failed_verify_leaves_the_line_alone(self):
        path = self.build()
        before = open(path, "rb").read()
        r = self.redactor(identity="third")  # a keeper key that cannot open what was spooled
        r.redact_jsonl(path)
        self.assertEqual(open(path, "rb").read(), before)
        self.assertEqual(r.deferred.get("verify_failed"), 7)
        r2 = self.redactor(identity=None)  # no private key and no explicit permission to verify structurally
        r2.redact_jsonl(path)
        self.assertEqual(open(path, "rb").read(), before)

    def test_a_structural_verify_is_allowed_only_when_asked_for(self):
        path = self.build()
        r = redact.Redactor(adopt.Adopter(self.spool, self.recipients), allow_structural=True)
        r.redact_jsonl(path)
        self.assertEqual(r.stats["lines_changed"], 7)

    def test_an_unfinished_last_line_is_deferred_and_left_alone(self):
        path = os.path.join(self.tmp, "p.jsonl")
        full = json.dumps(msg("k " + PLAIN, 1)) + "\n"
        tail = json.dumps(msg("k " + QUOTED, 2))[:-3]  # a writer is in the middle of this line
        open(path, "w").write(full + tail)
        r = self.redactor()
        r.redact_jsonl(path)
        data = open(path).read()
        self.assertTrue(data.endswith(tail))
        self.assertNotIn(PLAIN, data)
        self.assertEqual(r.deferred, {"partial_last_line": 1})

    def test_keys_are_never_changed_and_non_json_lines_are_handled_as_text(self):
        path = os.path.join(self.tmp, "k.jsonl")
        open(path, "w").write(json.dumps({PLAIN: "x" * 3}) + "\nplain text line with " + QUOTED + " inside\n")
        r = self.redactor()
        r.redact_jsonl(path)
        data = open(path).read().split("\n")
        self.assertIn(PLAIN, data[0])  # a secret used as a key is reported elsewhere, not rewritten here
        self.assertNotIn(QUOTED, data[1])
        self.assertEqual(len(data[1]), len("plain text line with " + QUOTED + " inside"))

    def test_the_cli_prints_only_counters_and_no_value_reaches_any_file_in_clear(self):
        path = self.build()
        p = subprocess.run([sys.executable, "-I", os.path.join(HERE, "redact.py"), "jsonl", path, "--spool", self.spool, "--recipients", self.recipients, "--keeper-identity", self.keeper_id], capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("lines_changed\t7", p.stdout)
        self.assertNotIn("FAKE", p.stdout + p.stderr)
        everything = self.all_files_text()
        for plant in (PLAIN, QUOTED, B64, UNI, SHORT, PEM_BODY):
            self.assertNotIn(plant.encode(), everything)
        line_record = next(json.loads(l) for l in open(os.path.join(self.spool, "records.jsonl")) if '"kind":"line"' in l)
        u = subprocess.run([sys.executable, "-I", os.path.join(HERE, "redact.py"), "--undo", line_record["handle"], "--spool", self.spool, "--keeper-identity", self.keeper_id], capture_output=True, text=True)
        self.assertEqual(u.returncode, 0, u.stderr)
        self.assertIn("status=restored", u.stdout)


APPENDER = r'''
import json, os, sys, time
path, n, kinds, pace = sys.argv[1], int(sys.argv[2]), sys.argv[3].split(","), float(sys.argv[4])
fd = os.open(path, os.O_WRONLY | os.O_APPEND)
for i in range(n):
    kind = kinds[i % len(kinds)]
    secret = "sk-ant-api03-FAKELIVE%05dFAKELIVE%05dFAKE" % (i, i)
    if kind == "plain": text = "live key " + secret
    elif kind == "quoted": text = 'say "' + secret + '" now'
    elif kind == "blob": text = "QUJDREVGR0g//" + secret + "//SElKS0xNTg=="
    else: text = "a clean live line number %d without anything secret in it" % i
    line = json.dumps({"type": "message", "seq": 1000 + i, "kind": kind, "secret": secret if kind != "clean" else None, "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}}) + "\n"
    os.write(fd, line.encode())  # one write on an O_APPEND descriptor: the kernel appends it whole
    time.sleep(pace)
os.close(fd)
'''


class S1LiveAppenderTest(Base):
    def test_an_appender_runs_while_redaction_rewrites_lines(self):
        path = os.path.join(self.tmp, "live.jsonl")
        with open(path, "w") as f:  # an initial body with secrets of every canary kind
            for i in range(40):
                f.write(json.dumps(msg("initial %d key sk-ant-api03-FAKEINIT%05dFAKEINIT%05dFAK" % (i, i, i), i)) + "\n")
        n_append = 150
        torn = {"count": 0, "reads": 0}
        stop = threading.Event()

        def reader():  # a second reader of the live file, as a resuming session would be
            while not stop.is_set():
                data = open(path, "rb").read()
                torn["reads"] += 1
                for raw in data.split(b"\n")[:-1]:
                    try:
                        json.loads(raw)
                    except ValueError:
                        torn["count"] += 1
                time.sleep(0.001)

        t = threading.Thread(target=reader)
        t.start()
        proc = subprocess.Popen([sys.executable, "-I", "-c", APPENDER, path, str(n_append), "plain,quoted,blob,clean", "0.03"])
        runs = grown = 0
        while proc.poll() is None:
            r = self.redactor()
            size_before = os.path.getsize(path)
            r.redact_jsonl(path)  # a pass while the appender is still writing
            grown += os.path.getsize(path) - size_before  # bytes the appender added DURING this pass: direct proof of overlap
            runs += 1
            time.sleep(0.01)
        self.assertEqual(proc.wait(), 0)
        final = self.redactor()
        final.redact_jsonl(path)  # the pass that picks up what arrived meanwhile
        stop.set()
        t.join()
        data = open(path, "rb").read()
        lines = [l for l in data.split(b"\n") if l.strip()]
        parsed = [json.loads(l) for l in lines]  # every line parses
        self.assertEqual(len(lines), 40 + n_append)  # no initial line and no appended line is lost
        seqs = sorted(p["seq"] for p in parsed if p["seq"] >= 1000)
        self.assertEqual(seqs, list(range(1000, 1000 + n_append)))  # every appended line, once
        self.assertEqual(len(set(p["seq"] for p in parsed)), 40 + n_append)
        for needle in (b"FAKELIVE", b"FAKEINIT"):
            self.assertNotIn(needle, data)  # the canaries are gone; none was left half-done
        self.assertGreater(grown, 4096)  # the file grew by more than 4 KB while passes were rewriting lines in it
        self.assertEqual(torn["count"], 0, "a reader saw a torn line %d times in %d reads" % (torn["count"], torn["reads"]))
        self.assertEqual(final.deferred, {})
        sys.stderr.write("S1 evidence: lines=%d appended=%d redaction_passes=%d bytes_appended_during_passes=%d reader_scans=%d torn_lines=%d\n" % (len(lines), n_append, runs, grown, torn["reads"], torn["count"]))


WRITER = r'''
import json, os, sqlite3, sys, time
path, flag, out, with_fts = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"
con = sqlite3.connect(path, timeout=5.0, isolation_level=None)
ok = failed = 0
i = 0
while not os.path.exists(flag):
    i += 1
    try:
        con.execute("BEGIN IMMEDIATE")
        con.execute("INSERT INTO notes(body, n) VALUES (?, ?)", ("second writer row %d with no secret" % i, i))
        if with_fts:
            con.execute("INSERT INTO docs(body) VALUES (?)", ("second writer search row %d" % i,))
        con.execute("COMMIT")
        ok += 1
    except Exception as e:
        failed += 1
        try: con.execute("ROLLBACK")
        except Exception: pass
    time.sleep(0.001)
json.dump({"ok": ok, "failed": failed}, open(out, "w"))
'''


class S5LiveWriterTest(Base):
    def make_db(self):
        path = os.path.join(self.tmp, "live.sqlite")
        con = sqlite3.connect(path, isolation_level=None)
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT, n INTEGER)")
        con.execute("CREATE TRIGGER notes_touch AFTER UPDATE ON notes BEGIN SELECT 1; END")
        plants = []
        con.execute("BEGIN")
        for i in range(1500):
            if i % 5 == 0:
                v = "xoxb-FAKE-%012d-FAKEDBROW%05d" % (i, i)
                plants.append(v)
                con.execute("INSERT INTO notes(body, n) VALUES (?, ?)", ("slack message %d %s tail" % (i, v), i))
            else:
                con.execute("INSERT INTO notes(body, n) VALUES (?, ?)", ("ordinary note %d with words in it" % i, i))
        con.execute("COMMIT")
        if HAS_FTS5:
            con.execute("CREATE VIRTUAL TABLE docs USING fts5(body)")
            con.execute("BEGIN")
            for i in range(300):
                if i % 5 == 0:
                    v = "xapp-1-FAKE%07d-%013d-FAKEFTS%05d" % (i, i, i)
                    plants.append(v)
                    con.execute("INSERT INTO docs(body) VALUES (?)", ("search me %s please" % v,))
                else:
                    con.execute("INSERT INTO docs(body) VALUES (?)", ("plain searchable text number %d" % i,))
            con.execute("COMMIT")
        con.close()
        return path, plants

    def raw_count(self, path, values):
        """Raw occurrences of each old value and of its two longest tokens (an FTS5 index holds terms, not values)."""
        main = open(path, "rb").read()
        wal = open(path + "-wal", "rb").read() if os.path.exists(path + "-wal") else b""
        needles = []
        for v in values:
            needles += [v.encode()] + [t.encode() for t in sorted(re.findall(r"[A-Za-z0-9]{8,}", v), key=len, reverse=True)[:2]]
        return sum(main.count(n) for n in needles), sum(wal.count(n) for n in needles)

    def test_a_second_writer_runs_during_the_redaction_and_nothing_old_is_left(self):
        path, plants = self.make_db()
        flag = os.path.join(self.tmp, "stop.flag")
        out = os.path.join(self.tmp, "writer.json")
        w = subprocess.Popen([sys.executable, "-I", "-c", WRITER, path, flag, out, "1" if HAS_FTS5 else "0"])
        time.sleep(0.3)  # the writer is already inserting
        r = self.redactor()
        r.redact_sqlite(path)
        time.sleep(0.2)
        open(flag, "w").close()
        self.assertEqual(w.wait(timeout=60), 0)
        w_res = json.load(open(out))
        self.assertEqual(w_res["failed"], 0, "the second writer was refused %d times" % w_res["failed"])
        self.assertGreater(w_res["ok"], 50)
        self.assertEqual(r.stats["cells_updated"], len(plants))
        self.assertEqual(r.deferred, {})
        self.assertEqual(r.stats["integrity_ok"], 1)
        self.assertEqual((r.stats["old_in_main"], r.stats["old_in_wal"], r.stats["old_in_fts"]), (0, 0, 0))
        # independent checks, not the redactor's own counters
        con = sqlite3.connect(path)
        self.assertEqual(con.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertEqual(con.execute("SELECT count(*) FROM notes WHERE body LIKE 'second writer row%'").fetchone()[0], w_res["ok"])
        if HAS_FTS5:
            self.assertEqual(con.execute("SELECT count(*) FROM docs WHERE body LIKE 'second writer search row%'").fetchone()[0], w_res["ok"])
            con.execute("INSERT INTO docs(docs) VALUES('integrity-check')")
            for v in [p for p in plants if p.startswith("xapp")] + [p for p in plants if p.startswith("xoxb")][:20]:
                tok = max(re.findall(r"[A-Za-z0-9]{6,}", v), key=len)
                self.assertEqual(con.execute("SELECT count(*) FROM docs WHERE docs MATCH ?", ('"%s"' % tok,)).fetchone()[0], 0, "the FTS index still finds an old value")
        con.close()
        self.assertEqual(self.raw_count(path, plants), (0, 0))
        con = sqlite3.connect(path)
        self.assertEqual(con.execute("SELECT count(*) FROM notes WHERE body LIKE '%[[SECRET:%'").fetchone()[0], 300)
        con.close()
        self.assertNotIn(b"FAKEDBROW", self.all_files_text())  # no value in the spool or the records either
        sys.stderr.write("S5 evidence: cells_updated=%d second_writer_ok=%d second_writer_refused=%d old_in_main=%d old_in_wal=%d old_in_fts=%d integrity_ok=%d checkpoint_busy=%d fts5=%d\n" % (r.stats["cells_updated"], w_res["ok"], w_res["failed"], r.stats["old_in_main"], r.stats["old_in_wal"], r.stats["old_in_fts"], r.stats["integrity_ok"], r.stats["checkpoint_busy"], int(HAS_FTS5)))

    @needs_fts5
    def test_post_check_is_not_fooled_by_another_connections_fts_write(self):
        """Regression (turn 05b): SQLite 3.46's PRAGMA integrity_check reads the CONNECTION's cached FTS5 structure. When
        another connection writes the FTS table after the redactor's connection last used it, the old connection reports
        'malformed inverted index' for a sound database. The post-check must use a fresh connection."""
        path, plants = self.make_db()
        r = self.redactor()
        original = r.finish_sqlite

        def other_writer_then_finish(con, p):
            other = sqlite3.connect(p, isolation_level=None, timeout=10)
            for i in range(5):
                other.execute("INSERT INTO docs(body) VALUES (?)", ("another connection row %d" % i,))
            other.close()
            return original(con, p)

        r.finish_sqlite = other_writer_then_finish
        r.redact_sqlite(path)
        self.assertEqual(r.stats["cells_updated"], len(plants))
        self.assertEqual(r.stats.get("integrity_ok"), 1, {k: v for k, v in r.stats.items() if k.startswith("integrity")})

    def test_undo_of_a_cell_restores_the_exact_text(self):
        path, plants = self.make_db()
        con = sqlite3.connect(path)
        before = con.execute("SELECT id, body FROM notes ORDER BY id").fetchall()
        con.close()
        r = self.redactor()
        r.redact_sqlite(path)
        recs = [json.loads(l) for l in open(os.path.join(self.spool, "records.jsonl"))]
        cells = {}
        for x in recs:
            if x["kind"] == "cell" and "notes.body" in x["location"]:
                cells.setdefault(x["object"], x["handle"])
        for hid in cells.values():
            self.assertEqual(redact.undo(self.spool, hid, self.keeper_id), "restored")
        con = sqlite3.connect(path)
        self.assertEqual(con.execute("SELECT id, body FROM notes ORDER BY id").fetchall(), before)
        con.close()

    def test_a_cell_that_changed_meanwhile_is_not_overwritten(self):
        path, plants = self.make_db()
        r = self.redactor()
        con = sqlite3.connect(path, isolation_level=None)
        old = con.execute("SELECT body FROM notes WHERE id = 1").fetchone()[0]
        self.assertFalse(redact.Redactor.cas_update(con, "notes", "body", 1, "not the current value", "X"))
        self.assertEqual(con.execute("SELECT body FROM notes WHERE id = 1").fetchone()[0], old)
        con.close()


if __name__ == "__main__":
    unittest.main()
