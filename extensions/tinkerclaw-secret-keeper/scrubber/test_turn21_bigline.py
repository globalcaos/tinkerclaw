"""Turn 21 (P1): no pass loads a line over max_line_mb. A bigger line is counted and listed; a streaming read-only scan
counts its findings. FAKE keys only."""
import io
import json
import os
import sys
import unittest

import redact
import scrubberd
from test_scrubberd import KEY1, KEY2, Base, msg


def one_line_doc(key, pad_bytes):
    """One JSON document on one line, no final newline, about pad_bytes long, the key near the end."""
    return json.dumps({"session": "x", "pad": "p" * pad_bytes, "messages": [{"role": "user", "text": "code " + key}]})


class TestIterLinesCap(unittest.TestCase):
    def test_a_line_over_the_cap_is_never_yielded_and_is_listed(self):
        import tempfile
        d = tempfile.mkdtemp(prefix="keeper-bigline-")
        p = os.path.join(d, "f.jsonl")
        small = msg("a") + "\n"
        big = "{" + '"x":"' + "y" * 5000 + '"}' + "\n"
        with open(p, "w") as f:
            f.write(small + big + small)
        r = redact.Redactor(None, report_only=True, max_line=1000)
        fd = os.open(p, os.O_RDONLY)
        try:
            got = list(r.iter_lines(fd, os.path.getsize(p), 0, final=True))
        finally:
            os.close(fd)
        self.assertEqual([len(b) for _, b in got], [len(small), len(small)])
        self.assertEqual(r.too_big, [(len(small), len(big))])
        self.assertEqual(r.stats.get("line_too_big"), 1)
        self.assertEqual(r.scanned_to, os.path.getsize(p))


class TestBigLinePass(Base):
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off"}

    def test_a_pass_skips_the_big_line_lists_it_and_still_works_the_lines_after_it(self):
        p = self.path("agents", "main", "sessions", "s.jsonl")
        self.write(p, json.dumps({"pad": "p" * 3_000_000, "t": KEY2}) + "\n" + msg("b " + KEY1) + "\n")
        size = os.path.getsize(p)
        cfg = self.cfg(max_line_mb=1)
        res1 = self.scrub(cfg)
        self.clock.t += 301
        res = self.scrub(cfg)
        text = self.read(p)
        self.assertNotIn(KEY1, text, "the small line after the big one is redacted")
        self.assertIn(KEY2, text, "the big line is not loaded, so not redacted")
        self.assertEqual(os.path.getsize(p), size)
        self.assertEqual(res1["counts"].get("transcripts.line_too_big", 0), 1, "read past once, not loaded")
        self.assertEqual(res["counts"].get("transcripts.line_too_big", 0), 0, "the next read starts after it")
        st = json.load(open(os.path.join(self.tmp, "state", "scrubber-state.json")))
        big = st["too_big"][p]
        self.assertEqual(big["offset"], 0)
        self.assertGreater(big["length"], 1_000_000)
        self.assertEqual(res["too_big"], 1)

    def test_scan_big_counts_findings_in_listed_lines_and_writes_nothing(self):
        p = self.path("agents", "main", "sessions", "s.jsonl")
        self.write(p, one_line_doc(KEY1, 2_500_000))
        before = self.read(p)
        cfg = self.cfg(max_line_mb=1)
        self.scrub(cfg)
        self.clock.t += 301
        self.scrub(cfg)
        s = scrubberd.Scrubber(cfg, clock=self.clock)
        res = s.scan_big(window=256 * 1024, overlap=4096)
        self.assertEqual(self.read(p), before)
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["path"], p)
        self.assertEqual(res[0]["findings"], 1)
        self.assertNotIn(KEY1, json.dumps(res))
        buf = io.StringIO()
        real, sys.stdout = sys.stdout, buf
        try:
            rc = scrubberd.main(["scan-big", "--config", cfg["path"]])
        finally:
            sys.stdout = real
        self.assertEqual(rc, 0, buf.getvalue())
        self.assertIn("kind=findings count=1", buf.getvalue())
        self.assertNotIn(KEY1, buf.getvalue())

    def test_a_finding_across_a_window_edge_is_counted_once(self):
        n = redact.count_findings_streaming(io.BytesIO(("a" * 1000 + " " + KEY1 + " " + "b" * 1000).encode()),
                                            0, 2000 + len(KEY1) + 2, None, window=1010, overlap=200)
        self.assertEqual(n, 1)


if __name__ == "__main__":
    unittest.main()


class TestOldContentStaysBehindNew(Base):
    """Turn 21 (P2): the dry run of the new scope (report mode, copy of the live state) had hot_lag 48, 113, 169 s:
    the one-time tail repair put ~39,000 old forensic entries and a new root's old files in the due queue, in front of
    new chat content. Old content goes to the backlog in every mode, and is read there in its class's mode."""
    classes = {"transcripts": "report", "logs": "off", "databases": "off", "archives": "off"}

    def old_file(self, name, key):
        p = self.path("agents", "main", "sessions", name)
        self.write(p, msg("x " + key) + "\n")
        os.utime(p, (os.path.getmtime(p) - 7200, os.path.getmtime(p) - 7200))
        return p

    def sstate(self):
        return json.load(open(os.path.join(self.tmp, "state", "scrubber-state.json")))

    def test_report_mode_a_first_seen_old_file_goes_to_the_backlog_and_is_counted_there(self):
        p = self.old_file("old.jsonl", KEY1)
        res = self.scrub()
        st = self.sstate()
        self.assertNotIn(p, st["due"], "old content is not hot")
        self.assertEqual(res["counts"].get("transcripts.files_read", 0), 0, "not read as new content")
        self.assertEqual(res["counts"].get("transcripts.backlog_read", 0), 1, "read in the backlog")
        self.assertIn(KEY1, self.read(p), "report mode never writes")
        rows = [r for r in self.ledger(waiting=True) if "would_redact" in r]
        self.assertEqual(len(rows), 1, "read in the backlog, in report mode")
        self.assertEqual(res["backlog_files"], 0)

    def test_tail_repair_sends_an_old_entry_to_the_backlog_and_keeps_a_recent_one_hot(self):
        old = self.old_file("old.jsonl", KEY1)
        new = self.path("agents", "main", "sessions", "new.jsonl")
        self.write(new, msg("y") + "\n")
        self.scrub()
        st = self.sstate()
        for p in (old, new):  # the pre-turn-20 record of an unfinished last line: read to 0, nothing pending
            st["files"][p].update(clean_to=0, waiting=False, open_from=None, size=os.path.getsize(p) + 1)
        st.pop("tails_repaired", None)
        json.dump(st, open(os.path.join(self.tmp, "state", "scrubber-state.json"), "w"))
        s = scrubberd.Scrubber(self.cfg(), clock=self.clock)
        self.assertIn(old, s.state.data["backlog"])
        self.assertFalse(s.state.data["files"][old].get("waiting"))
        self.assertNotIn(new, s.state.data["backlog"])
        self.assertTrue(s.state.data["files"][new].get("waiting"))


class TestUndoByRealPath(Base):
    """Turn 21: enforce on 20 real forensic copies, then one undo: FileNotFoundError on '<shaped>'. The undo record
    stores the location through safe_path, which masks a name with a 32-character run; every forensic session file
    (forensic-agent_main_tinker_xxxxxxxx.json) and every forensic dump has one. The record now keeps the real file path
    in its own field, read by undo only; printed locations stay masked."""
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off", "forensics": "enforce"}  # turn 22

    def test_a_redaction_in_a_long_named_forensic_file_can_be_undone(self):
        p = self.path("forensic-sessions", "forensic-agent_main_tinker_mx1n1whm.json")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as f:
            json.dump({"session": "x", "messages": [{"role": "user", "text": "code " + KEY1}]}, f)
        before = self.read(p)
        self.scrub()
        self.clock.t += 301
        self.scrub()
        self.assertNotIn(KEY1, self.read(p))
        recs = [json.loads(x) for x in open(os.path.join(self.spool, "records.jsonl"))]
        line = [r for r in recs if r.get("kind") == "line"][0]
        self.assertIn("<shaped>", line["location"], "the printed location stays masked")
        self.assertEqual(redact.undo(self.spool, line["handle"], identity=self.keeper_id), "restored")
        self.assertEqual(self.read(p), before)
