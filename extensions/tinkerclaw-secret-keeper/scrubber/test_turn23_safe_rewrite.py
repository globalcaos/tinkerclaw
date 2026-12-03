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
