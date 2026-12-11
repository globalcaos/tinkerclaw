"""Turn 29: a night with no live canary must not read as clean. The plumber plants a new set at the start of the night
(canary.replant), says in its report how many it planted and how many were live at its check, and the scrubber's
status and heartbeat carry the live count. Every secret is invented (FAKE or KCANARY). Scratch trees only."""
import contextlib
import glob
import io
import json
import os
import shutil
import tempfile
import time
import unittest
from unittest import mock

import canary
import keeperconf
import plumber
import scrubberd
from test_scrubberd import Base

D3 = "the password is FAKEturn29-Store-9"
NO_LIVE = "## NO LIVE CANARIES (priority one: the canary check proved nothing tonight)"
FAILED = "## CANARY REPLANT FAILED (priority one)"


def replanted(status, reason=None, planted=0, why=""):
    return {"status": status, "reason": reason, "planted": planted, "live": None, "why": why}


class Night(unittest.TestCase):
    """One plumber night on a scratch tree, every class in report mode, no keeper."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-t29night-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.stores = os.path.join(self.tmp, "stores")
        self.sess = os.path.join(self.stores, "agents", "main", "sessions")
        self.code = os.path.join(self.tmp, "code")
        self.state = os.path.join(self.tmp, "state")
        os.makedirs(self.sess)
        os.makedirs(self.code)
        with open(os.path.join(self.sess, "s.jsonl"), "w") as f:
            f.write(json.dumps({"type": "message", "message": {"role": "user", "content": D3}}) + "\n")
        self.cfgp = os.path.join(self.tmp, "c.json")
        with open(self.cfgp, "w") as f:
            json.dump({"recipients": os.path.join(self.tmp, "none.txt"), "spool": os.path.join(self.tmp, "spool"),
                       "state_dir": self.state, "backups_dir": os.path.join(self.tmp, "b"),
                       "kill_switch": os.path.join(self.tmp, "STOP"), "keeper_socket": os.path.join(self.tmp, "no.sock"),
                       "keeper_liveness": os.path.join(self.tmp, "liveness.json"), "roots": [self.stores],
                       "config_roots": [self.code], "git_repos": [], "classes": {c: "report" for c in keeperconf.CLASSES},
                       "fake_marker": "NOT-THE-MARKER"}, f)
        self.cfg = keeperconf.load(self.cfgp)
        self.t = time.time()

    def night(self, replant=None):
        """-> (exit code, the Plumber). With `replant`, canary.replant returns it."""
        p = plumber.Plumber(self.cfg, clock=lambda: self.t)
        with contextlib.ExitStack() as st:
            if replant is not None:
                st.enter_context(mock.patch.object(canary, "replant", return_value=replant))
            st.enter_context(contextlib.redirect_stderr(io.StringIO()))
            rc = p.run(since="2000-01-01")
        return rc, p

    def report(self):
        found = glob.glob(os.path.join(self.state, "reports", "plumber-report-*.md"))
        self.assertEqual(len(found), 1, "no report was written")
        with open(found[0]) as f:
            return f.read()

    def plant(self):
        paths = {"jsonl": os.path.join(self.sess, "keeper-canary", "keeper-canary-x.jsonl"),
                 "whole": os.path.join(self.sess, "keeper-canary", "keeper-canary-x-whole.jsonl"),
                 "log": os.path.join(self.stores, "logs", "keeper-canary-x.log"),
                 "sqlite": os.path.join(self.stores, "data", "keeper-canary.sqlite"),
                 "gz": os.path.join(self.stores, "logs", "keeper-canary-x.log.gz")}
        os.makedirs(os.path.dirname(paths["jsonl"]))
        os.makedirs(os.path.dirname(paths["log"]))
        canary.save_registry(self.cfg, {"canaries": canary.plant(paths, self.t - 60)})  # a minute old: pending

    # ---- a: no canary was live at the check

    def test_a_night_that_checked_no_canary_says_so(self):
        # the replant is set to do nothing: on this scratch config the real one refuses (its marker has dashes in it),
        # and this test is about a night whose check examined no canary, not about what the replant decides
        rc, p = self.night(replanted("not_due"))
        self.assertEqual(rc, 0, "the exit status does not change")
        self.assertEqual(p.canaries_live, 0)
        r = self.report()
        self.assertIn(NO_LIVE, r)
        self.assertIn("- No canary was live at the check, so a scrubber that had stopped cleaning would read the same as "
                      "one that works.", r)
        self.assertIn("- Replant tonight: not_due.", r)
        self.assertIn("| canaries found | 0 of 0 (no canary was live: nothing was checked) |", r)
        self.assertIn("| canaries live at tonight's check | 0 |", r)
        self.assertIn("| canaries planted tonight | 0 (not due) |", r)

    def test_main_sends_the_live_count_with_the_heartbeat(self):
        with mock.patch.object(plumber, "send_plumber_heartbeat", return_value="sent") as hb, \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            rc = plumber.main(["run", "--config", self.cfgp, "--since", "2000-01-01"])
        self.assertEqual(rc, 0)
        args, kw = hb.call_args
        self.assertEqual(args[1], "complete", "the status words do not change")
        self.assertEqual(args[3] if len(args) > 3 else kw.get("canaries_live"), 0)

    # ---- b: live canaries

    def test_a_night_with_live_canaries_has_no_such_section(self):
        self.plant()
        rc, p = self.night()
        self.assertEqual(rc, 0)
        self.assertEqual(p.canaries_live, 10)
        r = self.report()
        self.assertNotIn("NO LIVE CANARIES", r)
        self.assertIn("| canaries live at tonight's check | 10 |", r)
        self.assertIn("| canaries found | 0 of 0 (0 reported in a count-only store, 10 pending, 0 missed) |", r)

    # ---- c: what the replant did

    def test_the_replant_row_and_the_failure_section(self):
        cases = [
            (replanted("planted", "no_live", 10), "| canaries planted tonight | 10 (no_live) |", None),
            (replanted("planted", "stale", 10), "| canaries planted tonight | 10 (stale) |", None),
            (replanted("not_due"), "| canaries planted tonight | 0 (not due) |", None),
            (replanted("refused", why="outside_roots"), "| canaries planted tonight | 0 (refused: outside_roots) |",
             "- Replant tonight: refused (outside_roots); 0 of 10 planted."),
            (replanted("error", why="OSError"), "| canaries planted tonight | 0 (error: OSError) |",
             "- Replant tonight: error (OSError); 0 of 10 planted."),
            (replanted("error"), "| canaries planted tonight | 0 (error) |", "- Replant tonight: error; 0 of 10 planted."),
            (replanted("partial", planted=4, why="OSError"), "| canaries planted tonight | 4 (partial: OSError) |",
             "- Replant tonight: partial (OSError); 4 of 10 planted."),
        ]
        for rp, row, failed in cases:
            with self.subTest(rp=rp):
                rc, _ = self.night(rp)
                self.assertEqual(rc, 0)
                r = self.report()
                self.assertIn(row, r)
                if failed is None:
                    self.assertNotIn("CANARY REPLANT FAILED", r)
                else:
                    self.assertIn(FAILED + "\n\n" + failed + "\n", r)
                    # nothing was live at the check (the replant is mocked): both sections, this one first
                    self.assertLess(r.index(NO_LIVE), r.index(FAILED))
                    self.assertIn("- Replant tonight: %s." % failed[len("- Replant tonight: "):].split(";")[0], r)

    # ---- d: when the replant runs

    def test_replant_runs_once_before_the_scrubbers_pass(self):
        order = []

        def rp(cfg, now, home=None):
            order.append(("replant", now))
            return replanted("not_due")

        def scrubber_pass(full):
            order.append(("pass",))
            return {"status": "complete", "seconds": 0, "counts": {}}

        p = plumber.Plumber(self.cfg, clock=lambda: self.t)
        with mock.patch.object(canary, "replant", side_effect=rp) as m, mock.patch.object(p, "scrubber_pass", scrubber_pass):
            self.assertEqual(p.run(since="2000-01-01"), 0)
        self.assertEqual(order, [("replant", self.t), ("pass",)])
        self.assertIs(m.call_args[0][0], self.cfg)
        self.assertEqual(p.replant["status"], "not_due")

    def test_no_replant_under_the_kill_switch(self):
        open(self.cfg["kill_switch"], "w").close()
        with mock.patch.object(canary, "replant", return_value=replanted("planted", "no_live", 10)) as m:
            rc, p = self.night()
        self.assertEqual(rc, 0)
        self.assertEqual(m.call_count, 0)
        self.assertIsNone(p.replant)
        self.assertIsNone(p.canaries_live)


class PlumberHeartbeat(unittest.TestCase):
    """e: the optional field is sent only as a plain int."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-t29hb-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.sock = os.path.join(self.tmp, "k.sock")
        open(self.sock, "w").close()  # os.path.exists is all send_plumber_heartbeat asks of it

    def sent(self, *extra):
        with mock.patch.object(scrubberd.keeper_client, "call", return_value={"counted": True}) as call:
            self.assertEqual(plumber.send_plumber_heartbeat({"keeper_socket": self.sock}, "complete", 12.4, *extra), "sent")
        return call.call_args[0][0]

    def test_an_int_is_sent(self):
        self.assertEqual(self.sent(7), {"op": "plumber_heartbeat", "status": "complete", "seconds": 12, "canaries_live": 7})
        self.assertEqual(self.sent(0)["canaries_live"], 0)

    def test_none_a_bool_or_nothing_is_left_out(self):
        for extra in ((), (None,), (True,), (False,)):
            with self.subTest(extra=extra):
                self.assertEqual(self.sent(*extra), {"op": "plumber_heartbeat", "status": "complete", "seconds": 12})


class ScrubberLiveCount(Base):
    """f: the scrubber's summary, heartbeat and status carry the live count."""

    def registry(self, n_live, n_closed=0):
        """Registry entries with no value behind them (a digest is all a check needs to find nothing)."""
        e = {"rule": "d2-groq", "path": self.path("logs", "keeper-canary-none.log"), "where": "log", "planted": self.clock(),
             "deadline": self.clock() + 600, "hot": True}
        entries = [dict(e, digest="%012x" % i) for i in range(n_live)]
        entries += [dict(e, digest="%012x" % (100 + i), closed=self.clock(), result="found") for i in range(n_closed)]
        canary.save_registry(self.cfg(), {"canaries": entries})

    def broken_registry(self):
        os.makedirs(self.state, exist_ok=True)
        with open(os.path.join(self.state, "canaries.json"), "w") as f:
            f.write("{not json")

    def status(self):
        cfg = self.cfg()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(scrubberd.main(["status", "--config", cfg["path"]]), 0)
        return buf.getvalue()

    def last_pass(self):
        with open(os.path.join(self.state, "last-pass.json")) as f:
            return json.load(f)

    def test_summary_and_heartbeat_carry_the_live_count(self):
        self.registry(2, n_closed=3)
        cfg = self.cfg()
        res = self.scrub(cfg)
        self.assertEqual(res["canaries_live"], 2)
        self.assertEqual(self.last_pass()["canaries_live"], 2)
        hb = scrubberd.heartbeat_payload(cfg, res)
        self.assertIs(type(hb["canaries_live"]), int)
        self.assertEqual(hb["canaries_live"], 2)

    def test_no_registry_is_zero(self):
        res = self.scrub()
        self.assertEqual(res["canaries_live"], 0)
        self.assertEqual(scrubberd.heartbeat_payload(self.cfg(), res)["canaries_live"], 0)

    def test_a_registry_that_does_not_read_is_unknown(self):
        self.broken_registry()
        res = self.scrub(canaries=set())  # Scrubber() itself reads the registry first (load_canaries): passed in here
        self.assertIn("canaries_live", res)
        self.assertIsNone(res["canaries_live"])
        self.assertIsNone(self.last_pass()["canaries_live"])
        hb = scrubberd.heartbeat_payload(self.cfg(), res)
        self.assertIn("canaries_live", hb)
        self.assertIsNone(hb["canaries_live"])

    def test_status_prints_the_live_count(self):
        self.registry(3, n_closed=1)
        self.scrub()
        out = self.status()
        self.assertIn("canaries count=3 kind=live\n", out)
        self.assertNotIn("none_live", out)

    def test_status_says_none_live(self):
        self.scrub()
        out = self.status()
        self.assertIn("canaries count=0 kind=live\n", out)
        self.assertIn("canaries status=none_live\n", out)

    def test_status_says_it_without_a_last_pass(self):
        self.registry(0, n_closed=2)
        out = self.status()
        self.assertFalse(os.path.exists(os.path.join(self.state, "last-pass.json")))
        self.assertIn("canaries count=0 kind=live\n", out)
        self.assertIn("canaries status=none_live\n", out)

    def test_status_says_unknown_when_the_registry_does_not_read(self):
        # a registry file that does not parse already stops Scrubber() in load_canaries, before status prints anything;
        # the count itself is what is made unknown here
        with mock.patch.object(canary, "live_count", return_value=None):
            out = self.status()
        self.assertIn("canaries status=unknown kind=live\n", out)
        self.assertNotIn("none_live", out)


if __name__ == "__main__":
    unittest.main()
