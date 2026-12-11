"""Turn 13: the plumber's nightly heartbeat and the `no_plumber` alarm (a missed night, over 30 h)."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "scrubber"))
import heartbeat  # noqa: E402
import keeper_client  # noqa: E402
import plumber  # noqa: E402
from test_keeperd import Base  # noqa: E402

DAY = 30 * 3600


class TestPlumberHeartbeat(Base):
    def setUp(self):
        super().setUp()
        self.hb = self.k.heartbeat
        self.unit = ["keeper-plumber.service"]
        self.hb.peer_unit = lambda pid: self.unit[0]

    def send(self, status="complete", seconds=12, **extra):
        return keeper_client.call(dict({"op": "plumber_heartbeat", "status": status, "seconds": seconds}, **extra), sock=self.sock)

    def ledger(self):
        p = os.path.join(self.cfg["state_dir"], "ledger.tsv")
        return open(p).read() if os.path.exists(p) else ""

    def test_a_report_from_the_plumber_unit_counts(self):
        self.assertEqual(self.send()["counted"], True)
        self.assertIn("plumber\theartbeat\tcomplete\t12s", self.ledger())
        pub = self.hb.public()
        self.assertEqual(pub["plumber_status"], "complete")
        self.assertIsNotNone(pub["plumber_last_ok"])

    def test_a_report_from_anywhere_else_does_not_count(self):
        self.unit[0] = "tinker-chat-worker.service"
        self.assertEqual(self.send()["counted"], False)
        self.assertNotIn("plumber\theartbeat", self.ledger())
        self.assertEqual(self.hb.s["plumber"]["foreign"], 1)
        self.assertIsNone(self.hb.public()["plumber_last_ok"])

    def test_a_missed_night_is_an_alarm_and_a_good_run_clears_it(self):
        start = self.hb.started
        self.assertFalse(self.hb._tick(start + DAY - 60) and "no_plumber" in self.hb.public()["active"])
        self.hb._tick(start + DAY + 1)
        self.assertIn("no_plumber", self.hb.public()["active"])
        self.assertRegex(self.ledger(), r"scrubber\tno_plumber\ton\tover 30h")
        self.hb.clock = lambda: start + DAY + 2
        self.send()
        pub = self.hb.public()
        self.assertNotIn("no_plumber", pub["active"], "the cause is gone")
        self.assertIn("no_plumber", pub["open"], "it stays open until acknowledged")

    def test_a_failed_run_does_not_reset_the_night(self):
        start = self.hb.started
        self.hb.clock = lambda: start + 10
        self.send("complete")
        self.hb.clock = lambda: start + DAY
        self.send("failed")
        self.assertEqual(self.hb.public()["plumber_status"], "failed")
        self.hb._tick(start + 10 + DAY + 1)
        self.assertIn("no_plumber", self.hb.public()["active"], "30 h since the last GOOD run")

    def test_bad_fields_and_foreign_uids_are_refused(self):
        for req in ({"status": "fine", "seconds": 1}, {"status": "complete", "seconds": -1},
                    {"status": "complete", "seconds": "12"}, {"status": "complete"}):
            with self.assertRaises(keeper_client.KeeperError, msg=req):
                keeper_client.call(dict(req, op="plumber_heartbeat"), sock=self.sock)
        with self.assertRaises(heartbeat.Refused if hasattr(heartbeat, "Refused") else Exception):
            self.hb.plumber_rpc({"status": "complete", "seconds": 1}, os.getuid() + 12345, None, self.hb.clock())

    def test_turn29_the_live_count_is_kept(self):
        self.assertEqual(self.send(canaries_live=10)["counted"], True)
        self.assertEqual(self.hb.s["plumber"]["canaries_live"], 10)
        self.assertEqual(self.hb.public()["plumber_canaries_live"], 10)
        self.assertEqual(self.send()["counted"], True, "an old plumber sends no count")
        self.assertIsNone(self.hb.public()["plumber_canaries_live"], "absent = unknown")

    def test_turn29_a_bad_live_count_is_stored_as_unknown_never_refused(self):
        # a refused plumber heartbeat is a missed night (no_plumber): the optional count can never cause one
        for i, bad in enumerate(("10", True, False, -1, heartbeat.COVER_MAX + 1, 2.0, None, [1])):
            with self.subTest(bad=bad):
                self.assertEqual(self.send(seconds=20 + i, canaries_live=bad)["counted"], True)
                self.assertIsNone(self.hb.s["plumber"]["canaries_live"])
                self.assertIsNone(self.hb.public()["plumber_canaries_live"])
                self.assertIsNotNone(self.hb.public()["plumber_last_ok"])
                self.assertIn("plumber\theartbeat\tcomplete\t%ds" % (20 + i), self.ledger())

    def test_turn29_no_live_canary_opens_no_alarm(self):
        before = self.hb.public()["open"]
        self.send(canaries_live=0)
        pub = self.hb.public()
        self.assertEqual(pub["plumber_canaries_live"], 0)
        self.assertEqual(pub["open"], before, "the count is shown only: the alarm rules are unchanged")

    def test_the_plumber_sends_it(self):
        cfg = {"keeper_socket": self.sock}
        self.assertEqual(plumber.send_plumber_heartbeat(cfg, "complete", 7.6), "sent")
        self.assertIn("plumber\theartbeat\tcomplete\t7s", self.ledger())
        self.assertEqual(plumber.send_plumber_heartbeat(cfg, "complete", 3, 5), "sent")  # turn 29: with the live count
        self.assertEqual(self.hb.public()["plumber_canaries_live"], 5)
        self.assertEqual(plumber.send_plumber_heartbeat({"keeper_socket": self.sock + ".none"}, "complete", 1), "no_keeper")


if __name__ == "__main__":
    unittest.main()
