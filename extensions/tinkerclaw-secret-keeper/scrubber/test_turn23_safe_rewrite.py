"""Turn 23: compare before the write. Between reading a line and writing its redacted copy back (detection, adoption:
milliseconds to seconds) the file's own writer may rewrite it whole. The scrubber must then write nothing. The window
is widened on purpose by a hook in the adopter's line-copy call, which runs between the read and the write, and the
rewrite is done by a second process. FAKE keys only."""
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

import adopt
import scrubberd
import redact
from test_scrubberd import KEY1, Base, msg


def rewrite_in_other_process(path, text):
    subprocess.run([sys.executable, "-I", "-c", "import sys; open(sys.argv[1], 'w').write(sys.argv[2])", path, text], check=True)


class TestCompareBeforeWrite(Base):
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off", "forensics": "enforce"}

    def hooked(self, path, new_text):
        real = adopt.Adopter.adopt_object
        fired = []

        def hook(adopter, name, data):
            out = real(adopter, name, data)
            if not fired:
                fired.append(1)
                rewrite_in_other_process(path, new_text)
            return out
        return mock.patch.object(adopt.Adopter, "adopt_object", hook), fired

    def test_a_document_rewritten_longer_by_its_writer_is_not_overwritten(self):
        p = self.path("forensic-sessions", "forensic-agent_main_tinker_t23.json")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        self.write(p, json.dumps({"dumps": [{"text": "code " + KEY1}]}))
        newer = json.dumps({"dumps": [{"text": "code " + KEY1}, {"text": "a later dump, longer than the first " * 5}]})
        self.scrub()
        self.clock.t += 301
        patch, fired = self.hooked(p, newer)
        with patch:
            res = self.scrub()
        self.assertEqual(fired, [1], "the hook ran inside the window")
        self.assertEqual(self.read(p), newer, "the writer's new file is left exactly as written")
        json.loads(self.read(p))
        self.assertGreaterEqual(res["counts"].get("forensics.deferred.changed_since_read", 0), 1)
        self.clock.t += 301
        self.scrub()
        self.clock.t += 301
        self.scrub()
        text = self.read(p)
        self.assertNotIn(KEY1, text, "redacted on a later pass, once the file holds still")
        self.assertEqual(len(json.loads(text)["dumps"]), 2, "no dump lost")

    def test_a_line_changed_in_place_at_the_same_length_is_not_overwritten(self):
        p = self.path("agents", "main", "sessions", "s.jsonl")
        first = msg("a " + KEY1) + "\n"
        other = first.replace("a " + KEY1, "c " + "z" * len(KEY1))  # same length, other content
        self.assertEqual(len(first), len(other))
        self.write(p, first)
        self.scrub()
        self.clock.t += 301
        patch, fired = self.hooked(p, other)
        with patch:
            res = self.scrub()
        self.assertEqual(fired, [1])
        self.assertEqual(self.read(p), other)
        self.assertGreaterEqual(res["counts"].get("transcripts.deferred.changed_since_read", 0), 1)


class TestQuietFile(Base):
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off", "forensics": "enforce"}

    def test_a_forensic_file_written_inside_the_quiet_window_is_not_rewritten(self):
        p = self.path("forensic-sessions", "forensic-agent_main_tinker_q.json")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        self.write(p, json.dumps({"dumps": [{"text": "code " + KEY1}]}))
        cfg = self.cfg(forensics_quiet_seconds=900)
        self.clock.t = os.path.getmtime(p) + 10
        self.scrub(cfg)
        self.clock.t += 301  # past the finding's wait, still inside the quiet window (311 s < 900 s)
        res = self.scrub(cfg)
        self.assertIn(KEY1, self.read(p))
        self.assertGreaterEqual(res["counts"].get("forensics.deferred.not_quiet", 0), 1)
        self.clock.t += 700  # 1011 s after the last write: quiet
        self.scrub(cfg)
        self.clock.t += 301
        self.scrub(cfg)
        self.assertNotIn(KEY1, self.read(p))
        json.loads(self.read(p))

    def test_the_default_quiet_window_is_300_seconds(self):
        import keeperconf
        self.assertEqual(keeperconf.DEFAULTS["forensics_quiet_seconds"], 300)


class TestInterruptedDocument(Base):
    def setUp(self):
        super().setUp()
        self.p = self.path("forensic-sessions", "forensic-test.json")
        os.makedirs(os.path.dirname(self.p))
        self.line = msg("x" * len(KEY1)) + "\n"
        self.write(self.p, self.line * 2 + msg(KEY1) + "\n")
        self.config = self.cfg(forensics_quiet_seconds=0)

    def piece(self, cut=True, full=False, mode="report", during=None):
        # A fresh reader and a real state save per pass. The deadline lands before the second line.
        s = scrubberd.Scrubber(self.config, clock=self.clock)
        s.now = self.clock()
        with s.lock():
            state = s.open_state()
            try:
                def tick():
                    if during:
                        during()
                    return 0
                s.monotonic = mock.Mock(side_effect=[0, 2]) if cut else tick
                complete = s.do_lines(self.p, "forensics", mode, full, 1)
                entry = dict(state.data["files"][self.p])
                state.save()
                return complete, entry["clean_to"], s.counts, len(s.ledger_rows)
            finally:
                state.end()

    def test_quiet_recording_advances_after_each_cut_and_finds_the_last_line(self):
        self.assertEqual(self.piece()[:2], (False, len(self.line)))
        self.assertEqual(self.piece()[:2], (False, 2 * len(self.line)))
        complete, pos, counts, found = self.piece(cut=False)
        self.assertTrue(complete)
        self.assertEqual(pos, os.path.getsize(self.p))
        self.assertEqual(counts["forensics.lines_read"], 1)
        self.assertEqual(found, 1)

    def test_same_size_rewrite_with_restored_mtime_starts_over(self):
        self.piece()
        st = os.stat(self.p)
        self.write(self.p, msg(KEY1) + "\n" + self.line * 2)
        os.utime(self.p, ns=(st.st_atime_ns, st.st_mtime_ns))
        self.assertEqual(self.piece()[-1], 1)

    def test_full_or_different_mode_starts_over(self):
        self.piece()
        self.assertEqual(self.piece(full=True)[1], len(self.line))
        self.assertEqual(self.piece(mode="enforce")[1], len(self.line))

    def test_replacement_before_open_cannot_use_an_old_write_offset(self):
        self.piece(mode="enforce")
        self.clock.t += 301
        before_open = redact.Redactor.redact_jsonl
        replacement = "A" * len(self.line) + msg(KEY1) + "\n"
        def swap(reader, path, *args, **kwargs):
            self.write(path + ".replacement", replacement)
            os.replace(path + ".replacement", path)
            return before_open(reader, path, *args, **kwargs)
        with mock.patch.object(redact.Redactor, "redact_jsonl", swap), mock.patch.object(os, "pwrite") as write:
            finished, _, counts, _ = self.piece(cut=False, mode="enforce")
        write.assert_not_called()
        self.assertFalse(finished)
        self.assertEqual(counts["forensics.deferred.changed_since_read"], 1)
        self.assertTrue(self.read(self.p) == replacement)

    def test_prefix_rewrite_before_write_keeps_the_tail_intact(self):
        self.piece(mode="enforce")
        self.clock.t += 301
        adopt_line = adopt.Adopter.adopt_object
        def change_prefix(adopter, name, data):
            with open(self.p, "r+b") as f:
                f.write(b" ")
            return adopt_line(adopter, name, data)
        with mock.patch.object(adopt.Adopter, "adopt_object", change_prefix), mock.patch.object(os, "pwrite") as write:
            finished, _, counts, _ = self.piece(cut=False, mode="enforce")
        write.assert_not_called()
        self.assertFalse(finished)
        self.assertEqual(counts["forensics.deferred.changed_since_read"], 1)

    def test_first_read_with_a_concurrent_rewrite_stays_due(self):
        def rewrite():
            self.write(self.p, msg(KEY1) + "\n" + self.line * 2)
        self.assertFalse(self.piece(cut=False, during=rewrite)[0])
        self.assertEqual(self.piece()[-1], 1)

    def test_queued_full_read_resumes_across_passes(self):
        for step in (1, 2, 3):
            s = scrubberd.Scrubber(self.config, clock=self.clock, monotonic=lambda: 0)
            s.now, s.last_save, s.sw = self.clock(), 0, mock.Mock()
            s.cfg["classes"]["forensics"] = "report"
            with s.lock():
                state = s.open_state()
                try:
                    if step == 1:
                        state.data["index"][self.p] = ["f", os.stat(self.p).st_ino, -1, 1, 0]
                        state.data["due"][self.p] = [s.now, 1]
                    original = s.redactor
                    def one_line(*args):
                        reader = original(*args)
                        reader.monotonic = mock.Mock(side_effect=[0, 2])
                        return reader
                    s.redactor = one_line
                    s.work_list([self.p], 1)
                    self.assertEqual(self.p in state.data["due"], step < 3)
                    if step < 3:
                        self.assertEqual(state.data["files"][self.p]["clean_to"], step * len(self.line))
                    else:
                        s.sw.read_whole_done.assert_called_once_with(self.p)
                        self.assertEqual(len(s.ledger_rows), 1)
                    state.save()
                finally:
                    state.end()

    def test_rewrite_during_resume_leaves_the_whole_file_due(self):
        self.piece()
        def rewrite():
            self.write(self.p, msg(KEY1) + "\n" + self.line * 2)
        self.assertFalse(self.piece(cut=False, during=rewrite)[0])
        self.assertEqual(self.piece()[-1], 1)


class TestWholeDocumentReread(Base):
    """Found by run B of the turn-23 two-at-once check: after a redaction the scrubber resumed at the old end of the
    file (clean_to), as for an append-only file. The writer then rewrote the document whole with the old key put back,
    and the scrubber never read the start again: the key stayed for all 200 rounds."""
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off", "forensics": "enforce"}

    def test_a_document_rewritten_whole_with_the_key_put_back_is_read_from_the_start(self):
        p = self.path("forensic-sessions", "forensic-agent_main_tinker_w.json")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        doc = {"dumps": [{"text": "code " + KEY1}]}
        self.write(p, json.dumps(doc))
        self.scrub()
        self.clock.t += 301
        self.scrub()
        self.assertNotIn(KEY1, self.read(p))
        doc["dumps"].append({"text": "a later dump " * 20})  # the writer persists its memory: old text back, longer
        self.write(p, json.dumps(doc))
        self.scrub()
        self.clock.t += 301
        self.scrub()
        self.clock.t += 301
        self.scrub()
        self.assertNotIn(KEY1, self.read(p))
        self.assertEqual(len(json.loads(self.read(p))["dumps"]), 2)


if __name__ == "__main__":
    unittest.main()
