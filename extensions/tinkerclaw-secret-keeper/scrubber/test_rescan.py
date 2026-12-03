"""2026-11-29: `scrubberd.py rescan`. A rule added after a file was read clean does not make the scrubber read that file
again (it is read again only when it changes), so the Amazon sign-in code pasted into a chat stayed in clear. rescan
puts named files back into the backlog from their first byte. Scratch stores only; every value is FAKE."""
import contextlib
import fcntl
import io
import json
import os

import detect
import scrubberd
from test_scrubberd import Base, msg

CODE = "FAKEcodeFAKEcodeFAKEcode"
URL = "https://www.amazon.es/ap/maplanding?openid.mode=id_res&openid.oa2.authorization_code=%s&openid.oa2.scope=x" % CODE
RULES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "rules", "detectors.json")


class TestRescan(Base):
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off"}

    def setUp(self):
        super().setUp()
        with open(RULES, encoding="utf-8") as f:
            spec = json.load(f)
        spec["rules"] = [r for r in spec["rules"] if "amazon" not in r["id"]]  # the rules of the morning
        self.old_rules = os.path.join(self.tmp, "old-detectors.json")
        with open(self.old_rules, "w", encoding="utf-8") as f:
            json.dump(spec, f)
        self.p = self.path("agents", "main", "sessions", "s1.jsonl")
        self.write(self.p, msg("hello") + "\n" + msg("signed in: " + URL, 1) + "\n")

    def scrub_with(self, rules):
        s = scrubberd.Scrubber(self.cfg(), clock=self.clock)
        s.det = detect.load_detectors(rules)
        return s.run_pass()

    def rescan(self, paths, wait=5):
        return scrubberd.Scrubber(self.cfg(), clock=self.clock).rescan(paths, wait=wait)

    def test_a_new_rule_alone_leaves_old_content_and_rescan_redacts_it(self):
        self.scrub_with(self.old_rules)
        self.clock.t += 600
        self.scrub_with(self.old_rules)
        self.assertIn(CODE, self.read(self.p), "the old rules do not know the code")
        self.clock.t += 600
        self.scrub_with(RULES)
        self.assertIn(CODE, self.read(self.p), "THE GAP: an unchanged file is not read again after a rule change")
        self.assertEqual(self.rescan([self.p]), [(self.p, "queued")])
        self.scrub_with(RULES)
        text = self.read(self.p)
        self.assertNotIn(CODE, text)
        self.assertRegex(text, r"maplanding\?openid\.mode=id_res&openid\.oa2\.authorization_code=\[\[SECRET:[a-z2-7]{8}\]\]&openid\.oa2\.scope=x",
                         "only the value is replaced: the address stays readable")
        for line in text.splitlines():
            json.loads(line)
        rows = [r for r in self.ledger() if r.endswith("\tredacted")]
        self.assertEqual(len(rows), 1)
        self.assertIn("d2-amazon-oa2-code", rows[0])
        self.assertNotIn(CODE, "\n".join(self.ledger(waiting=True)))
        st = json.load(open(os.path.join(self.state, "scrubber-state.json")))
        self.assertNotIn(self.p, st["backlog"], "done: out of the backlog")

    def test_a_file_still_being_written_waits_its_300_seconds(self):
        self.scrub_with(self.old_rules)
        self.clock.t += 600
        self.scrub_with(self.old_rules)
        with open(self.p, "a", encoding="utf-8") as f:  # the chat goes on: the file changed a moment ago
            f.write(msg("next turn", 2) + "\n")
        self.scrub_with(RULES)
        self.assertEqual(self.rescan([self.p]), [(self.p, "queued")])
        self.scrub_with(RULES)
        self.assertIn(CODE, self.read(self.p), "inside the wait: not yet")
        self.clock.t += 301
        self.scrub_with(RULES)
        self.assertNotIn(CODE, self.read(self.p))

    def test_what_rescan_refuses_and_says_why(self):
        self.scrub_with(RULES)
        outside = os.path.join(self.tmp, "outside.jsonl")
        self.write(outside, msg("x") + "\n")
        log = self.path("logs", "gw.log")
        self.write(log, "line\n")
        new = self.path("agents", "main", "sessions", "s2.jsonl")
        self.write(new, msg("y") + "\n")
        got = dict(self.rescan([outside, os.path.join(self.tmp, "missing.jsonl"), log, new, self.spool]))
        self.assertEqual(got[outside], "outside_roots")
        self.assertEqual(got[os.path.join(self.tmp, "missing.jsonl")], "not_a_file")
        self.assertEqual(got[log], "not_enforced")
        self.assertEqual(got[new], "not_seen_yet")
        self.assertEqual(got[self.spool], "not_a_file")

    def test_a_running_pass_holds_it_off(self):
        self.scrub_with(RULES)
        os.makedirs(self.state, exist_ok=True)
        with open(os.path.join(self.state, "scrubber.lock"), "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.rescan([self.p], wait=1), [(self.p, "busy")])

    def test_the_command_prints_paths_and_words_only(self):
        self.scrub_with(self.old_rules)
        cfgp = os.path.join(self.tmp, "scrubber.json")
        self.cfg()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = scrubberd.main(["rescan", self.p, "--config", cfgp])
        self.assertEqual(rc, 0, buf.getvalue())
        self.assertIn("rescan path=", buf.getvalue())
        self.assertIn("status=queued", buf.getvalue())
        self.assertIn("rescan count=1 kind=queued", buf.getvalue())
        self.assertNotIn("FAKE", buf.getvalue())
