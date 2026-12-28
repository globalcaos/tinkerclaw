"""Turn 29, the whole night: the plumber plants the canary set itself, the scrubber takes it away, and nothing about it is
mistaken for a leak. Real plumber runs, real scrubber passes and the real hunt on a scratch home, with the classes set as in
the live config (transcripts and logs enforce, databases and archives report). Every value is invented.

What this proves that the unit tests cannot: the replant sits before the scrubber's first pass, the planted values are
skipped by the hunt (the fake marker), no ticket names a canary, the adoptions are "canary", and a night with no live
canary is named in the report and in the heartbeat instead of reading as a clean check."""
import glob
import json
import os
import re
import time
import unittest
from unittest import mock

import canary
import keeperconf
import plumber
from test_turn29_canary_replant import ReplantBase

NIGHT = 24 * 3600


class NightBase(ReplantBase):
    classes = {"transcripts": "enforce", "logs": "enforce", "databases": "report", "archives": "report", "forensics": "report"}

    def setUp(self):
        super().setUp()
        patch = mock.patch.object(keeperconf, "HOME", self.home)  # the live places are built under the scratch home
        patch.start()
        self.addCleanup(patch.stop)
        self.code = os.path.join(self.tmp, "code")
        os.makedirs(self.code)

    def cfg(self, **over):
        base = {"config_roots": [self.code], "git_repos": [], "keeper_liveness": os.path.join(self.tmp, "liveness.json"),
                "databases_enforce": []}
        base.update(over)
        return super().cfg(**base)

    def night(self, cfg, hours_to_the_check=0):
        """One plumber night at the injected clock -> (exit code, the report's text). With hours_to_the_check, the night is
        as in life: the plumber starts, the scrubber's minute timer runs for that long, and then the canary check reads."""
        real_check = canary.check
        date = time.strftime("%Y-%m-%d", time.gmtime(self.clock()))

        def check_later(cfg_, clock=time.time):
            if hours_to_the_check:
                self.minute_passes(cfg_, 3)  # a first sight, then the wait is over, then the removal
                self.clock.t += hours_to_the_check * 3600
            return real_check(cfg_, clock=clock)

        with mock.patch.object(canary, "check", check_later):
            rc = plumber.Plumber(cfg, clock=self.clock).run(since="2000-01-01")
        with open(os.path.join(cfg["state_dir"], "reports", "plumber-report-%s.md" % date), encoding="utf-8") as f:
            return rc, f.read()

    def row(self, report, what):
        m = re.search(r"^\| %s \| (.*) \|$" % re.escape(what), report, re.M)
        self.assertIsNotNone(m, "no row %r in the report" % what)
        return m.group(1)

    def minute_passes(self, cfg, n=3):
        """The scrubber's own timer, once a minute in life: a first sight, then the wait is over."""
        for _ in range(n):
            self.clock.t += 301
            self.scrub(cfg)

    def adoption_statuses(self):
        p = os.path.join(self.spool, "records.jsonl")
        if not os.path.exists(p):
            return []
        with open(p, encoding="utf-8") as f:
            return [json.loads(x).get("status") for x in f if '"kind":"adoption"' in x]

    def tickets_naming_a_canary(self, cfg):
        n = 0
        for p in glob.glob(os.path.join(cfg["state_dir"], "tickets", "*")):
            with open(p, encoding="utf-8", errors="replace") as f:
                n += "keeper-canary" in f.read()
        return n


class TestAGoodNight(NightBase):
    def test_a_night_plants_a_set_before_the_scrubbers_pass_and_the_report_says_so(self):
        cfg = self.cfg()
        order = []
        real_replant, real_pass = canary.replant, plumber.Plumber.scrubber_pass

        def replant(*a, **k):
            order.append("replant")
            return real_replant(*a, **k)

        def scrubber_pass(self_, full):
            order.append("pass")
            return real_pass(self_, full)

        with mock.patch.object(canary, "replant", replant), mock.patch.object(plumber.Plumber, "scrubber_pass", scrubber_pass):
            rc, report = self.night(cfg)
        self.assertEqual(rc, 0, report)
        self.assertEqual(order, ["replant", "pass"], "one replant per night, and before the scrubber's pass")
        self.assertEqual(self.row(report, "canaries planted tonight"), "10 (no_live)")
        self.assertEqual(self.row(report, "canaries live at tonight's check"), "10")
        self.assertNotIn("NO LIVE CANARIES", report)
        self.assertNotIn("CANARY REPLANT FAILED", report)
        live = canary.live_entries(canary.load_registry(cfg))
        self.assertEqual(len(live), 10)
        places = {e["path"] for e in live}
        self.assertEqual(len(places), 5, "two transcripts, a log, an archive and the database")
        self.assertTrue(all(p.startswith(self.home) and os.path.exists(p) for p in places))
        self.assertTrue(all(e.get("reported") for e in live), "the plumber's own pass was the first sight of all ten: each has its ledger row")

    def test_a_second_night_inside_the_period_plants_nothing(self):
        cfg = self.cfg()
        self.night(cfg)
        self.clock.t += 2 * 3600
        rc, report = self.night(cfg)
        self.assertEqual(rc, 0, report)
        self.assertEqual(self.row(report, "canaries planted tonight"), "0 (not due)")
        self.assertEqual(len(canary.load_registry(cfg)["canaries"]), 10, "no second set")
        self.assertEqual(canary.live_count(cfg), 1, "this night's pass took nine away; the archive canary (36 h deadline) is live")

    def test_four_nights_in_a_row_each_check_examines_ten_canaries_or_more(self):
        """The live config has databases and archives in report mode: the archive canary has a 36 h deadline, so one more
        of them is live at each night's check until two nights later. Planted nightly, the count settles at 12."""
        cfg = self.cfg()
        seen = []
        for night in range(4):
            if night:
                self.clock.t += NIGHT - 3 * 3600  # the next night starts 24 h after the last one did
            rc, report = self.night(cfg, hours_to_the_check=3)
            self.assertEqual(rc, 0, "night %d\n%s" % (night + 1, report))
            seen.append((self.row(report, "canaries planted tonight"), int(self.row(report, "canaries live at tonight's check"))))
            for bad in ("NO LIVE CANARIES", "CANARY REPLANT FAILED", "CANARY MISSED", "CANARY NOT REPORTED IN TIME"):
                self.assertNotIn(bad, report, "night %d" % (night + 1))
        self.assertIn("The previous canary set was over 20 hours old", report)
        self.assertEqual([n for _, n in seen], [10, 11, 12, 12])
        self.assertEqual([p for p, _ in seen], ["10 (no_live)"] + ["10 (stale)"] * 3)

    def test_the_set_trips_no_count_no_ticket_and_is_adopted_as_canary(self):
        cfg = self.cfg()
        _, first = self.night(cfg)
        self.assertEqual(self.row(first, "L1 matches since the last report (all searches, including copies)"), "0",
                         "ten values sit in the stores, inside their wait: the hunt skips them as made-up")
        self.minute_passes(cfg)
        self.clock.t += NIGHT
        rc, second = self.night(cfg, hours_to_the_check=3)
        self.assertEqual(rc, 0, second)
        self.assertEqual(self.row(second, "L1 matches since the last report (all searches, including copies)"), "0",
                         "the database and archive canaries stay in place by design (report mode): still not counted")
        self.assertEqual(self.row(second, "L2 open tickets (new or still seen tonight: 0)"), "0")
        self.assertEqual(self.tickets_naming_a_canary(cfg), 0)
        statuses = self.adoption_statuses()
        self.assertGreaterEqual(len(statuses), 5, "the five values in enforced stores were taken away and adopted")
        self.assertEqual(set(statuses), {"canary"}, "no new, no needs-rotation: the scrubber knew every digest")

    def test_without_the_marker_the_hunt_would_count_the_set(self):
        """The control for the test above: the same night with values that carry no marker."""
        cfg = self.cfg()
        real = canary.make_canaries
        with mock.patch.object(canary, "make_canaries", lambda marker="": real("")):
            _, first = self.night(cfg)
        counted = int(self.row(first, "L1 matches since the last report (all searches, including copies)"))
        self.assertGreaterEqual(counted, 5, "unmarked, the five hot values inside their wait are listed as real leaks")


class TestANightWithNothingLive(NightBase):
    def test_a_night_that_could_not_plant_is_named_and_exits_as_before(self):
        cfg = self.cfg(roots=[self.stores])  # the live places are outside the scrubber's roots: the call refuses
        rc, report = self.night(cfg)
        self.assertEqual(rc, 0, "the exit code is unchanged: the keeper takes only complete / missed_canary / stopped / failed")
        self.assertEqual(self.row(report, "canaries planted tonight"), "0 (refused: outside_roots)")
        self.assertEqual(self.row(report, "canaries live at tonight's check"), "0")
        self.assertEqual(self.row(report, "canaries found"), "0 of 0 (no canary was live: nothing was checked)")
        self.assertIn("## NO LIVE CANARIES (priority one: the canary check proved nothing tonight)", report)
        self.assertIn("## CANARY REPLANT FAILED (priority one)", report)
        self.assertIn("- Replant tonight: refused (outside_roots); 0 of 10 planted.", report)
        self.assertEqual(sum(1 for _, _, fs in os.walk(self.home) for _ in fs), 0, "nothing was written outside the roots")

    def heartbeat_of_a_night(self, **over):
        """plumber.main on the scratch config -> (exit code, the arguments its heartbeat call got)."""
        sent = []
        cfg = self.cfg(**over)
        with mock.patch.object(plumber, "send_plumber_heartbeat", lambda *a, **k: sent.append((a, k)) or "sent"):
            rc = plumber.main(["run", "--config", cfg["path"]])
        (args, kw), = sent
        return rc, args, kw

    def test_the_heartbeat_names_the_live_count_of_a_night_that_planted(self):
        rc, args, kw = self.heartbeat_of_a_night()
        self.assertEqual((rc, args[1]), (0, "complete"))
        self.assertEqual(kw.get("canaries_live", args[3] if len(args) > 3 else None), 10)

    def test_the_heartbeat_names_zero_for_a_night_that_could_not(self):
        rc, args, kw = self.heartbeat_of_a_night(roots=[self.stores])
        self.assertEqual((rc, args[1]), (0, "complete"), "the status word is unchanged: the keeper accepts only its four")
        self.assertEqual(kw.get("canaries_live", args[3] if len(args) > 3 else None), 0)


if __name__ == "__main__":
    unittest.main()
