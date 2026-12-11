"""Turn 29: the canary check had nothing to check. All 20 canaries were closed by 2026-11-29 and nothing planted new ones, so
the plumber's report read "canaries found 0 of 0" every night, a green that would stay green if the scrubber stopped
cleaning. `canary.replant` plants a new set by itself: when none is live, or when the newest canary is older than
REPLANT_SECONDS. These tests cover the rule, the guards (only where the scrubber looks, only with a usable fake marker, never
over an unreadable registry), a failure half way, and one real end-to-end run of the scrubber over a planted set. Every value
is invented; the live places are built under a scratch home."""
import gzip
import json
import os
import sqlite3
import time
import unittest
from unittest import mock

import canary
import detect
from test_scrubberd import Base

PLACES = (".openclaw/agents/main/sessions", ".openclaw/logs", ".openclaw/data")
TEN = sorted(rule for rule, _, _ in canary.CANARY_SHAPES)


class ReplantBase(Base):
    def setUp(self):
        super().setUp()
        self.home = os.path.join(self.tmp, "home")
        self.roots = [os.path.join(self.home, p) for p in PLACES]
        for r in self.roots:
            os.makedirs(r)

    def cfg(self, **over):
        base = {"roots": self.roots, "databases_enforce": [os.path.join(self.home, ".openclaw/data/keeper-canary.sqlite")]}
        base.update(over)
        return super().cfg(**base)

    def tree(self):
        return sorted(os.path.relpath(os.path.join(d, f), self.home) for d, _, fs in os.walk(self.home) for f in fs)

    def closed(self, planted, n=3):
        """n canaries a check already closed (digest, rule, place and times only, as the registry holds them)."""
        return [{"digest": "%012x" % i, "rule": "d2-groq", "path": "/gone", "where": "append", "planted": planted - i,
                 "deadline": planted, "hot": True, "closed": planted, "result": "found"} for i in range(n)]

    def stamp(self, now):
        return time.strftime("%Y%m%dT%H%M%S", time.gmtime(now))

    def planted_values(self):
        """Every canary-shaped value now sitting in the scratch places -> [(rule, value)]. For the tests only."""
        det = detect.load_detectors()
        texts = []
        for d, _, fs in os.walk(self.home):
            for f in fs:
                p = os.path.join(d, f)
                if f.endswith(".gz"):
                    with gzip.open(p, "rb") as g:
                        texts.append(g.read().decode())
                elif f.endswith(".sqlite"):
                    con = sqlite3.connect("file:%s?mode=ro" % p, uri=True)
                    try:
                        texts += [r[0] for r in con.execute("SELECT body FROM canary")]
                    finally:
                        con.close()
                elif not f.endswith(("-wal", "-shm")):
                    with open(p, encoding="utf-8") as h:
                        texts.append(h.read())
        return [(s["rule"], t[s["start"]:s["end"]]) for t in texts for s in detect.detect(t, det) if s["rule"] in TEN]


class TestTheRule(ReplantBase):
    def test_a_registry_with_every_canary_closed_gets_a_new_set(self):
        cfg, now = self.cfg(), self.clock()
        canary.save_registry(cfg, {"canaries": self.closed(now - 100)})
        res = canary.replant(cfg, now, home=self.home)
        self.assertEqual(res, {"status": "planted", "reason": "no_live", "planted": 10, "live": 10, "why": ""})
        reg = canary.load_registry(cfg)
        self.assertEqual(len(reg["canaries"]), 13, "the three closed ones stay")
        new = canary.live_entries(reg)
        self.assertEqual(sorted(e["rule"] for e in new), TEN, "the same ten rules as the first plant")
        for e in new:
            self.assertTrue(e["path"].startswith(self.home) and os.path.exists(e["path"]), e["where"])
        self.assertEqual({e["hot"] for e in new}, {True, False}, "nine hot places and one archive, as before")

    def test_no_registry_file_at_all_gets_a_new_set(self):
        cfg = self.cfg()
        self.assertFalse(os.path.exists(canary.registry_path(cfg)))
        res = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual((res["status"], res["reason"], res["planted"], res["live"]), ("planted", "no_live", 10, 10))

    def test_live_canaries_and_a_young_newest_get_no_new_set(self):
        cfg, now = self.cfg(), self.clock()
        canary.replant(cfg, now, home=self.home)
        files, reg = self.tree(), canary.load_registry(cfg)
        res = canary.replant(cfg, now + 3600, home=self.home)
        self.assertEqual(res, {"status": "not_due", "reason": None, "planted": 0, "live": 10, "why": ""})
        self.assertEqual(self.tree(), files, "nothing was written")
        self.assertEqual(canary.load_registry(cfg), reg)

    def test_the_newest_canary_older_than_the_period_gets_a_set_even_with_live_ones(self):
        cfg, now = self.cfg(), self.clock()
        canary.replant(cfg, now, home=self.home)
        res = canary.replant(cfg, now + canary.REPLANT_SECONDS + 1, home=self.home)
        self.assertEqual(res, {"status": "planted", "reason": "stale", "planted": 10, "live": 20, "why": ""})
        self.assertEqual(len(canary.load_registry(cfg)["canaries"]), 20)

    def test_the_period_is_older_than_not_as_old_as(self):
        cfg, now = self.cfg(), self.clock()
        canary.replant(cfg, now, home=self.home)
        self.assertEqual(canary.replant(cfg, now + canary.REPLANT_SECONDS, home=self.home)["status"], "not_due")
        self.assertEqual(canary.replant(cfg, now + canary.REPLANT_SECONDS + 1, home=self.home)["status"], "planted")

    def test_a_closed_canary_still_counts_as_the_newest(self):
        """A stuck live canary from last week and a closed one from 2 hours ago: the set is young, nothing is planted until
        the period ends. The stuck one does not make every night a replant night by itself."""
        cfg, now = self.cfg(), self.clock()
        stuck = dict(self.closed(now)[0], planted=now - 7 * 86400, deadline=now - 7 * 86400 + 600)
        stuck.pop("closed"), stuck.pop("result")
        canary.save_registry(cfg, {"canaries": [stuck] + self.closed(now - 7200, n=1)})
        self.assertEqual(canary.replant(cfg, now, home=self.home)["status"], "not_due")
        res = canary.replant(cfg, now + 20 * 3600, home=self.home)
        self.assertEqual((res["status"], res["reason"], res["live"]), ("planted", "stale", 11))

    def test_the_period_is_within_what_the_master_allowed(self):
        self.assertLessEqual(canary.REPLANT_SECONDS, 7 * 86400, "turn 29 order: at most 7 days")


class TestTheGuards(ReplantBase):
    def test_a_set_is_never_planted_outside_the_scrubbers_roots(self):
        cfg = self.cfg(roots=[os.path.join(self.tmp, "elsewhere")])
        res = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual(res, {"status": "refused", "reason": "no_live", "planted": 0, "live": 0, "why": "outside_roots"})
        self.assertEqual(self.tree(), [], "not one file was written")
        self.assertFalse(os.path.exists(canary.registry_path(cfg)))

    def test_one_place_outside_is_enough_to_refuse_the_whole_set(self):
        cfg = self.cfg(roots=self.roots[:2])  # sessions and logs, but not data (the database)
        res = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual((res["status"], res["why"]), ("refused", "outside_roots"))
        self.assertEqual(self.tree(), [])

    def test_a_place_on_the_never_list_is_refused(self):
        cfg = self.cfg(never=["*keeper-canary*"])
        res = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual((res["status"], res["why"]), ("refused", "outside_roots"))
        self.assertEqual(self.tree(), [])

    def test_without_a_usable_fake_marker_nothing_is_planted(self):
        """A value without the marker would be listed by the plumber's hunt as a real leak where it stays in place."""
        for marker in ("", "has-a-dash", "X" * 29, "sp ace"):
            with self.subTest(marker=marker):
                res = canary.replant(self.cfg(fake_marker=marker), self.clock(), home=self.home)
                self.assertEqual((res["status"], res["why"], res["planted"]), ("refused", "marker_unusable", 0))
                self.assertEqual(self.tree(), [])

    def test_the_marker_the_owner_set_is_the_one_used(self):
        cfg = self.cfg(fake_marker="NOTREAL")
        res = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual(res["status"], "planted")
        values = self.planted_values()
        self.assertEqual(len(values), 10)
        self.assertTrue(all("NOTREAL" in v for _, v in values))

    def test_an_unreadable_registry_plants_nothing_and_is_left_as_it_is(self):
        cfg = self.cfg()
        os.makedirs(self.state)
        p = canary.registry_path(cfg)
        for junk in (b"{not json", b"[]", b'{"canaries": [7]}', b'{"canaries": [{"planted": "x"}]}'):
            with self.subTest(junk=junk):
                with open(p, "wb") as f:
                    f.write(junk)
                res = canary.replant(cfg, self.clock(), home=self.home)
                self.assertEqual(res, {"status": "error", "reason": None, "planted": 0, "live": None, "why": "registry_unreadable"})
                self.assertEqual(self.tree(), [])
                with open(p, "rb") as f:
                    self.assertEqual(f.read(), junk)


class TestFailures(ReplantBase):
    def test_a_failure_before_anything_is_written_is_an_error_not_an_exception(self):
        cfg = self.cfg()
        with mock.patch.object(canary, "make_canaries", side_effect=RuntimeError("a canary shape no longer matches its detector: x")):
            res = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual(res, {"status": "error", "reason": "no_live", "planted": 0, "live": 0, "why": "RuntimeError"})
        self.assertFalse(os.path.exists(canary.registry_path(cfg)))

    def test_a_failure_half_way_registers_what_was_written_and_says_partial(self):
        """The archive is the tenth write. With its file already there plant() stops after nine: those nine are on disk, so
        they must be in the registry, or the scrubber would adopt them as real secrets."""
        cfg, now = self.cfg(), self.clock()
        gz = os.path.join(self.home, ".openclaw/logs/keeper-canary-%s.log.gz" % self.stamp(now))
        with gzip.open(gz, "wb") as f:
            f.write(b"in the way")
        res = canary.replant(cfg, now, home=self.home)
        self.assertEqual(res, {"status": "partial", "reason": "no_live", "planted": 9, "live": 9, "why": "FileExistsError"})
        reg = canary.load_registry(cfg)
        self.assertEqual(len(reg["canaries"]), 9)
        self.assertEqual(len(self.planted_values()), 9, "and nine values are in place")

    def test_a_failure_saving_the_registry_is_an_error(self):
        cfg = self.cfg()
        with mock.patch.object(canary, "save_registry", side_effect=OSError("disk full")):
            res = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual((res["status"], res["planted"], res["why"]), ("error", 0, "OSError"))
        self.assertFalse(os.path.exists(canary.registry_path(cfg)))

    def test_replant_never_raises_but_an_interrupt_gets_through(self):
        cfg = self.cfg()
        with mock.patch.object(canary, "live_paths", side_effect=ValueError("odd")):
            res = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual((res["status"], res["reason"], res["why"]), ("error", "no_live", "ValueError"))
        with mock.patch.object(canary, "plant", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                canary.replant(cfg, self.clock(), home=self.home)


class TestTheValues(ReplantBase):
    def test_the_made_up_marker_sits_in_every_value_and_the_length_is_unchanged(self):
        for (rule, prefix, n), (got_rule, value) in zip(canary.CANARY_SHAPES, canary.make_canaries("FAKE")):
            self.assertEqual(got_rule, rule)
            self.assertTrue(value.startswith(prefix + "FAKE"), rule)
            self.assertEqual(len(value), len(prefix) + n, "the same length as without the marker, so the shape still matches")

    def test_without_a_marker_the_values_are_as_they_were(self):
        for (rule, prefix, n), (_, value) in zip(canary.CANARY_SHAPES, canary.make_canaries()):
            self.assertTrue(value.startswith(prefix))
            self.assertEqual(len(value), len(prefix) + n)

    def test_every_planted_value_is_found_by_its_detector_and_carries_the_marker(self):
        cfg = self.cfg()
        canary.replant(cfg, self.clock(), home=self.home)
        values = self.planted_values()
        self.assertEqual(sorted(r for r, _ in values), TEN)
        for rule, value in values:
            self.assertIn(cfg["fake_marker"], value, rule)

    def test_live_paths_are_built_under_the_home_given(self):
        p = canary.live_paths("S", "/h")
        self.assertEqual(p["jsonl"], "/h/.openclaw/agents/main/sessions/keeper-canary/keeper-canary-S.jsonl")
        self.assertEqual(p["sqlite"], "/h/.openclaw/data/keeper-canary.sqlite")
        self.assertTrue(canary.live_paths("S")["log"].startswith(os.path.expanduser("~")), "no home given: the real one")


class TestTheCounts(ReplantBase):
    def test_live_count_is_none_when_the_registry_does_not_read(self):
        cfg = self.cfg()
        self.assertEqual(canary.live_count(cfg), 0, "no registry yet: nothing live")
        canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual(canary.live_count(cfg), 10)
        with open(canary.registry_path(cfg), "w") as f:
            f.write("{broken")
        self.assertIsNone(canary.live_count(cfg), "unknown is never reported as zero")

    def test_the_scrubber_takes_the_planted_set_away_as_canary_and_the_check_says_what_it_examined(self):
        cfg, now = self.cfg(), self.clock()
        canary.replant(cfg, now, home=self.home)
        first = canary.check(cfg, clock=self.clock)
        self.assertEqual((first["live"], first["found"], first["pending"]), (10, 0, 10), "ten live, none taken yet")
        for _ in range(4):
            self.scrub(cfg)
            self.clock.t += 301
        second = canary.check(cfg, clock=self.clock)
        self.assertEqual((second["live"], second["found"], second["missed"], second["overdue"]), (10, 10, [], []))
        third = canary.check(cfg, clock=self.clock)
        self.assertEqual((third["live"], third["found"]), (0, 0), "all closed: a check with 0 live proves nothing")
        statuses = []
        with open(os.path.join(self.spool, "records.jsonl"), encoding="utf-8") as f:
            statuses = [json.loads(x).get("status") for x in f if '"kind":"adoption"' in x]
        self.assertEqual(len(statuses), 10)
        self.assertEqual(set(statuses), {"canary"}, "adopted as canaries: no ticket, no needs-rotation")
        self.assertEqual(self.planted_values(), [], "and not one value is left in place")
        again = canary.replant(cfg, self.clock(), home=self.home)
        self.assertEqual((again["status"], again["reason"], again["live"]), ("planted", "no_live", 10))


if __name__ == "__main__":
    unittest.main()
