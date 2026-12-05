"""Turn 22: forensic-sessions and forensic-dumps are class `forensics`, shipped in report mode, so the live scrubber can
soak the new scope before it redacts there. FAKE keys only."""
import contextlib
import io
import json
import os
import unittest

import keeperconf
import scrubberd
from test_scrubberd import KEY1, Base, read_state


def one_line_doc(path, key):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump({"session": "x", "messages": [{"role": "user", "text": "code " + key}]}, f)  # no final newline


class TestForensicsClass(Base):
    classes = {"transcripts": "enforce", "logs": "enforce", "databases": "off", "archives": "off"}  # no forensics key

    def run_cli(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            rc = scrubberd.main(list(argv))
        return rc, buf.getvalue()

    def test_the_two_folders_are_forensics_and_nothing_else_moved(self):
        h = keeperconf.HOME
        self.assertEqual(scrubberd.store_class(h + "/.openclaw/forensic-sessions/forensic-a.json", "text"), "forensics")
        self.assertEqual(scrubberd.store_class(h + "/.openclaw/forensic-dumps/x.json", "text"), "forensics")
        self.assertEqual(scrubberd.store_class(h + "/.openclaw/agents/main/sessions/s.jsonl", "text"), "transcripts")
        self.assertEqual(scrubberd.store_class(h + "/.openclaw/data/tinker-ui-snapshot.t.html", "text"), "logs")

    def test_a_config_without_the_class_gets_report(self):
        self.assertEqual(self.cfg()["classes"]["forensics"], "report")
        self.assertEqual(keeperconf.DEFAULTS["classes"]["forensics"], "report")

    def test_report_by_default_counts_and_never_writes_enforce_redacts(self):
        p = self.path("forensic-sessions", "forensic-agent_main_tinker_x.json")
        one_line_doc(p, KEY1)
        self.scrub()
        self.clock.t += 301
        res = self.scrub()
        self.assertIn(KEY1, self.read(p))
        self.assertTrue(any(r.endswith("\twould_redact") for r in self.ledger()))
        self.assertEqual(res["enforce"]["forensics"]["mode"], "report")
        cfg = self.cfg(classes=dict(self.classes, forensics="enforce"))
        self.scrub(cfg)
        self.clock.t += 301
        self.scrub(cfg)
        self.assertNotIn(KEY1, self.read(p))

    def test_an_index_entry_coded_as_a_transcript_moves_to_forensics_once(self):
        p = self.path("forensic-dumps", "d.json")
        one_line_doc(p, "nothing")
        self.scrub()
        sp = os.path.join(self.tmp, "state", "scrubber-state.json")
        st = read_state(os.path.join(self.tmp, "state"))
        st["index"][p][0] = "t"
        st.pop("forensics_class", None)
        json.dump(st, open(sp, "w"))
        s = scrubberd.Scrubber(self.cfg(), clock=self.clock)
        self.assertEqual(s.state.data["index"][p][0], "f")

    def test_check_config_says_yes_or_no_and_prints_no_value(self):
        good = self.cfg()["path"]
        self.assertEqual(self.run_cli("check-config", "--config", good)[0], 0)
        bad = os.path.join(self.tmp, "bad.json")
        json.dump({"classes": {"forensics": "loud"}, "_note": KEY1}, open(bad, "w"))
        rc, out = self.run_cli("check-config", "--config", bad)
        self.assertEqual(rc, 1)
        self.assertNotIn(KEY1, out)

    def test_set_class_backs_up_writes_and_refuses_a_bad_mode_without_a_change(self):
        p = self.cfg()["path"]
        before = self.read(p)
        rc, out = self.run_cli("set-class", "forensics", "loud", "--config", p)
        self.assertEqual(rc, 2)
        self.assertEqual(self.read(p), before)
        rc, out = self.run_cli("set-class", "forensics", "enforce", "--config", p)
        self.assertEqual(rc, 0, out)
        self.assertEqual(json.load(open(p))["classes"]["forensics"], "enforce")
        backups = [f for f in os.listdir(self.tmp) if f.startswith("scrubber.json.bak-")]
        self.assertEqual(len(backups), 1)
        self.assertEqual(self.read(os.path.join(self.tmp, backups[0])), before)
        self.assertEqual(keeperconf.load(p)["classes"]["transcripts"], "enforce", "other classes untouched")

    def test_status_lists_every_class_with_its_switch(self):
        self.scrub()
        rc, out = self.run_cli("status", "--config", self.cfg()["path"])
        self.assertEqual(rc, 0, out)
        self.assertIn("class name=forensics status=report", out)
        self.assertIn("class name=transcripts status=enforce", out)


if __name__ == "__main__":
    unittest.main()
