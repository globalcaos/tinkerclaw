"""Tests for plumber.py and canary.py on scratch trees. Every secret is invented (FAKE or KCANARY). No real store."""
import contextlib
import glob
import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest

import adopt
import canary
import keeperconf
import plumber
import safeout
from test_adopt import keypair

KEY_STORE = "sk-ant-api03-FAKEPLUMBSTOREFAKEPLUMBSTORE1"
KEY_CONF = "ghp_" + "FAKEPLUMBCONFIGFAKEPLUMBCONFIGFAKE12"
KEY_GIT = "gsk_FAKEPLUMBGITFAKEPLUMBGITFAKE00"
D3 = "the password is FAKEhunter2-Long"


def git(*a, cwd):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"] + list(a),
                   cwd=cwd, check=True, capture_output=True)


class TestPlumber(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-plumber-")
        self.keeper_id, kp = keypair(self.tmp, "keeper")
        _, rp = keypair(self.tmp, "recovery")
        self.rcpt = os.path.join(self.tmp, "recipients.txt")
        with open(self.rcpt, "w") as f:
            f.write(kp + "\n" + rp + "\n")
        self.stores = os.path.join(self.tmp, "stores")
        sess = os.path.join(self.stores, "agents", "main", "sessions")
        os.makedirs(sess)
        with open(os.path.join(sess, "s.jsonl"), "w") as f:
            f.write(json.dumps({"type": "message", "message": {"role": "user", "content": "k " + KEY_STORE + " and " + D3}}) + "\n")
        self.code = os.path.join(self.tmp, "code")
        os.makedirs(self.code)
        self.script = os.path.join(self.code, "deploy.sh")
        with open(self.script, "w") as f:
            f.write("#!/bin/sh\necho start\nexport GH=" + KEY_CONF + "\n")
        self.repo = os.path.join(self.tmp, "repo")
        remote = os.path.join(self.tmp, "remote.git")
        subprocess.run(["git", "init", "-q", "--bare", remote], check=True)
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        with open(os.path.join(self.repo, "notes.txt"), "w") as f:
            f.write("groq " + KEY_GIT + "\n")
        git("add", "notes.txt", cwd=self.repo)
        git("commit", "-q", "-m", "c", cwd=self.repo)
        git("remote", "add", "origin", remote, cwd=self.repo)
        git("push", "-q", "origin", "HEAD:refs/heads/main", cwd=self.repo)
        git("fetch", "-q", "origin", cwd=self.repo)
        self.state = os.path.join(self.tmp, "state")
        self.t = [1_800_000_000.0]

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def cfg(self, mode="enforce"):
        p = os.path.join(self.tmp, "c.json")
        with open(p, "w") as f:
            json.dump({"recipients": self.rcpt, "spool": os.path.join(self.tmp, "spool"), "state_dir": self.state,
                       "backups_dir": os.path.join(self.tmp, "b"), "kill_switch": os.path.join(self.tmp, "STOP"), "keeper_socket": os.path.join(self.tmp, "no-keeper.sock"),
                       "keeper_liveness": os.path.join(self.tmp, "liveness.json"),
                       "roots": [self.stores], "config_roots": [self.code], "git_repos": [self.repo],
                       "classes": {c: mode for c in keeperconf.CLASSES}, "fake_marker": "NOT-THE-MARKER"}, f)
        return keeperconf.load(p)

    def run_plumber(self, cfg, **kw):
        return plumber.Plumber(cfg, clock=lambda: self.t[0]).run(since="2000-01-01", **kw)

    def all_outputs(self):
        text = ""
        for p in glob.glob(os.path.join(self.state, "**", "*"), recursive=True):
            if os.path.isfile(p):
                with open(p, encoding="utf-8", errors="replace") as f:
                    text += f.read()
        return text

    def test_classes_tickets_and_no_value_anywhere(self):
        cfg = self.cfg()
        script_before = open(self.script).read()
        rc = self.run_plumber(cfg)
        self.assertEqual(rc, 0)
        self.t[0] += 301
        rc = self.run_plumber(cfg)
        self.assertEqual(rc, 0)
        sess = open(os.path.join(self.stores, "agents", "main", "sessions", "s.jsonl")).read()
        self.assertNotIn(KEY_STORE, sess, "L1 was not redacted through the scrubber path")
        self.assertIn(D3, sess, "a D3 suspect was changed")
        self.assertEqual(open(self.script).read(), script_before, "an L2 file was edited")
        tickets = [json.load(open(p)) for p in glob.glob(os.path.join(self.state, "tickets", "*.json"))]
        self.assertEqual(len(tickets), 1)
        self.assertEqual(tickets[0]["line"], 3)
        self.assertEqual(tickets[0]["rule"], "d2-github-token")
        self.assertEqual(tickets[0]["status"], "open")
        # L2: a copy is adopted (status live), the file is untouched, the ticket keeps the handle only
        self.assertEqual(len(tickets[0]["adopted"]), 1)
        hid = tickets[0]["adopted"][0]
        self.assertEqual(adopt.decrypt(os.path.join(self.tmp, "spool", hid + ".age"), self.keeper_id), KEY_CONF.encode())
        recs = [json.loads(x) for x in open(os.path.join(self.tmp, "spool", "records.jsonl")) if '"adoption"' in x]
        self.assertEqual([x["status"] for x in recs if x["handle"] == hid], ["live"])
        self.assertEqual(sum(1 for x in recs if x["store"] == "config-code"), 1, "a second night must not adopt the ticket again")
        date = sorted(glob.glob(os.path.join(self.state, "reports", "l3-*.json")))[-1]
        l3 = json.load(open(date))["entries"]
        self.assertEqual([e["rule"] for e in l3], ["d2-groq"])
        l4 = json.load(open(sorted(glob.glob(os.path.join(self.state, "reports", "l4-*.json")))[-1]))["entries"]
        self.assertGreaterEqual(len(l4), 1)
        report = open(sorted(glob.glob(os.path.join(self.state, "reports", "plumber-report-*.md")))[-1]).read()
        self.assertIn("| L1 redacted by the scrubber since the last night | 1 |", report)
        out = self.all_outputs()
        for v in (KEY_STORE, KEY_CONF, KEY_GIT, "FAKEhunter2-Long"):
            self.assertNotIn(v, out)
        self.assertTrue(safeout._clean(report))

    def test_report_carries_the_keeper_probe(self):
        """Turn 09: the probe table goes into the plumber report (status codes only)."""
        cfg = self.cfg()
        self.run_plumber(cfg)
        report = open(sorted(glob.glob(os.path.join(self.state, "reports", "plumber-report-*.md")))[-1]).read()
        self.assertIn("| keeper keys dead (last probe) | no probe file |", report)
        with open(os.path.join(self.tmp, "liveness.json"), "w") as f:
            json.dump({"written": "2026-11-28T17:00:00Z", "services": {
                "manus": {"liveness": "dead", "probe_status": 401, "checked_at": "2026-11-28T16:50:00Z"},
                "openrouter": {"liveness": "alive", "probe_status": 200, "checked_at": "2026-11-28T16:50:00Z"}}}, f)
        self.t[0] += 301
        self.run_plumber(cfg)
        report = open(sorted(glob.glob(os.path.join(self.state, "reports", "plumber-report-*.md")))[-1]).read()
        self.assertIn("| keeper keys dead (last probe) | 1 |", report)
        self.assertIn("| manus | dead | 401 | 2026-11-28T16:50:00Z |", report)
        self.assertIn("| openrouter | alive | 200 |", report)

    def test_ticket_is_idempotent(self):
        cfg = self.cfg()
        self.run_plumber(cfg)
        first = json.load(open(glob.glob(os.path.join(self.state, "tickets", "*.json"))[0]))
        self.t[0] += 86400
        self.run_plumber(cfg, full=True)
        files = glob.glob(os.path.join(self.state, "tickets", "*.json"))
        self.assertEqual(len(files), 1)
        again = json.load(open(files[0]))
        self.assertEqual(again["opened"], first["opened"])
        self.assertEqual(again["status"], "open")

    def test_missed_canary_exits_1(self):
        # turn 24: every class off, so the scrubber never sees them: past its deadline a canary is a miss. (Before turn 24
        # this test used report mode; there a canary the scrubber reported now reads reported: next test.)
        cfg = self.cfg(mode="off")
        paths = {"jsonl": os.path.join(self.stores, "agents/main/sessions/keeper-canary/keeper-canary-t.jsonl"),
                 "whole": os.path.join(self.stores, "agents/main/sessions/keeper-canary/keeper-canary-t-whole.jsonl"),
                 "log": os.path.join(self.stores, "logs/keeper-canary-t.log"), "sqlite": os.path.join(self.stores, "data/keeper-canary.sqlite"),
                 "gz": os.path.join(self.stores, "logs/keeper-canary-t.log.gz")}
        canary.save_registry(cfg, {"canaries": canary.plant(paths, self.t[0])})
        self.t[0] += 700
        rc = self.run_plumber(cfg)
        self.assertEqual(rc, 1)
        report = open(sorted(glob.glob(os.path.join(self.state, "reports", "plumber-report-*.md")))[-1]).read()
        self.assertIn("CANARY MISSED", report)
        self.assertIn("0 of 9 (0 reported in a count-only store, 1 pending, 9 missed)", report)

    def test_a_canary_reported_in_a_count_only_store_is_not_a_miss(self):
        cfg = self.cfg(mode="report")  # every class counts only: the value stays by design, a ledger row is the pass
        paths = {"jsonl": os.path.join(self.stores, "agents/main/sessions/keeper-canary/keeper-canary-t.jsonl"),
                 "whole": os.path.join(self.stores, "agents/main/sessions/keeper-canary/keeper-canary-t-whole.jsonl"),
                 "log": os.path.join(self.stores, "logs/keeper-canary-t.log"), "sqlite": os.path.join(self.stores, "data/keeper-canary.sqlite"),
                 "gz": os.path.join(self.stores, "logs/keeper-canary-t.log.gz")}
        canary.save_registry(cfg, {"canaries": canary.plant(paths, self.t[0])})
        self.t[0] += 700
        rc = self.run_plumber(cfg)
        report = open(sorted(glob.glob(os.path.join(self.state, "reports", "plumber-report-*.md")))[-1]).read()
        self.assertNotIn("CANARY MISSED", report)
        self.assertEqual(rc, 0, report[:2000])
        self.assertIn("reported in a count-only store, 1 pending, 0 missed)", report)

    def test_fake_marker_values_are_not_ticketed(self):
        cfg = self.cfg()
        cfg["fake_marker"] = "FAKE"
        self.run_plumber(cfg)
        self.assertEqual(glob.glob(os.path.join(self.state, "tickets", "*.json")), [])
        l3 = json.load(open(sorted(glob.glob(os.path.join(self.state, "reports", "l3-*.json")))[-1]))["entries"]
        self.assertEqual(l3, [])

    def test_kill_switch(self):
        cfg = self.cfg()
        open(os.path.join(self.tmp, "STOP"), "w").close()
        self.t[0] += 1000
        self.assertEqual(self.run_plumber(cfg), 0)
        self.assertIn(KEY_STORE, open(os.path.join(self.stores, "agents", "main", "sessions", "s.jsonl")).read())


class TestCanary(unittest.TestCase):
    def test_shapes_match_their_detectors_and_are_fresh(self):
        a, b = canary.make_canaries(), canary.make_canaries()
        self.assertEqual(len(a), 10)
        self.assertEqual(len({v for _, v in a} & {v for _, v in b}), 0)
        self.assertTrue(all(safeout.value_digest(v) for _, v in a), "a canary under 20 characters cannot be registered")

    def test_scratch_drill_finds_10_of_10(self):
        buf = io.StringIO()
        out = safeout.Out(buf)
        found = canary.scratch_drill(out)
        self.assertEqual(found, 10, buf.getvalue())
        self.assertIn("adoptions count=10 status=canary", buf.getvalue())
        self.assertNotIn("KCANARY", buf.getvalue())

    def test_live_paths_are_new_dedicated_files(self):
        paths = canary.live_paths("20261128T000000")
        for k, p in paths.items():
            self.assertIn("keeper-canary", os.path.basename(p), k)
        tmp = tempfile.mkdtemp(prefix="keeper-canary-new-")
        try:
            p = os.path.join(tmp, "x.jsonl")
            open(p, "w").close()
            with self.assertRaises(FileExistsError):
                canary.new_file(p)
        finally:
            shutil.rmtree(tmp)


if __name__ == "__main__":
    unittest.main()
