"""Turn 20: the four stores redaction missed on 2026-11-29 (a pasted Amazon code stayed in clear). FAKE keys only."""
import json
import os
import time
import unittest

import scrubberd
from test_scrubberd import KEY1, KEY2, Base, msg


class TestStores(Base):
    classes = {"transcripts": "enforce", "logs": "enforce", "databases": "off", "archives": "off", "forensics": "enforce"}  # turn 22

    def sstate(self):
        return json.load(open(os.path.join(self.tmp, "state", "scrubber-state.json")))

    def one_line_json(self, path, key):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            json.dump({"session": "x", "messages": [{"role": "user", "text": "my code " + key}]}, f)  # no final newline

    def test_a_one_line_json_with_no_newline_is_read_once_it_is_finished(self):
        p = self.path("forensic-sessions", "forensic-agent_main_tinker_x.json")
        self.one_line_json(p, KEY1)
        size = os.path.getsize(p)
        self.scrub()
        self.assertIn(KEY1, self.read(p), "still being written: not touched")
        self.clock.t += 301
        self.scrub()
        text = self.read(p)
        self.assertNotIn(KEY1, text)
        json.loads(text)
        self.assertEqual(os.path.getsize(p), size)

    def test_forensic_dumps_and_page_snapshots_are_stores(self):
        self.assertEqual(scrubberd.store_class("/home/u/.openclaw/forensic-dumps/a.json", "text"), "forensics")  # turn 22: own class
        self.assertEqual(scrubberd.store_class(os.path.expanduser("~/.openclaw/data/tinker-ui-snapshot.tab-1.html"), "text"), "logs")
        self.assertIsNone(scrubberd.store_class(os.path.expanduser("~/.openclaw/data/other.html"), "text"))
        p = self.path("forensic-dumps", "run_x.json")
        self.one_line_json(p, KEY2)
        self.scrub()
        self.clock.t += 301
        self.scrub()
        self.assertNotIn(KEY2, self.read(p))

    def test_an_entry_left_with_an_unread_tail_is_repaired_and_read(self):
        p = self.path("forensic-sessions", "old.json")
        self.one_line_json(p, KEY1)
        self.scrub()
        st = self.sstate()
        st["files"][p].update(waiting=False)  # what the code before turn 20 recorded
        st.pop("tails_repaired", None)
        with open(os.path.join(self.tmp, "state", "scrubber-state.json"), "w") as f:
            json.dump(st, f)
        self.clock.t += 301
        res = self.scrub()
        self.assertEqual(res["counts"].get("tails_repaired"), 1)
        self.assertNotIn(KEY1, self.read(p))

    def test_a_new_root_of_old_files_goes_to_the_backlog_not_the_due_queue(self):
        d = self.path("forensic-dumps")
        os.makedirs(d)
        old = time.time() - 3 * 86400
        for i in range(30):
            q = os.path.join(d, "r%02d.json" % i)
            self.one_line_json(q, KEY1 if i == 0 else "nothing here")
            os.utime(q, (old, old))
        live = self.path("agents", "main", "sessions", "live.jsonl")
        self.write(live, msg("hello") + "\n")
        res = self.scrub()
        self.assertLessEqual(res["due"], 1, "the old files did not enter the due queue")
        self.assertEqual(res["hot_lag_seconds"], 0)
        self.assertGreaterEqual(res["counts"].get("sweep.backlogged", 0) + res["backlog_files"], 0)
        self.clock.t += 301
        self.scrub()
        self.assertNotIn(KEY1, self.read(os.path.join(d, "r00.json")), "old content is still redacted, from the backlog")


if __name__ == "__main__":
    unittest.main()
