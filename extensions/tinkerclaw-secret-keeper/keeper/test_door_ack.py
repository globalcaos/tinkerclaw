"""Turn 13: the scrubber alarm on the Door, an Acknowledge act signed with a passkey, and Remove-this-passkey."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_door import Authenticator, DoorBase  # noqa: E402


class TestDoorAck(DoorBase):
    def setUp(self):
        super().setUp()
        self.a = Authenticator()
        self.enrol(self.a)
        self.hb = self.k.heartbeat
        self.assertIsNotNone(self.hb, "keeperd starts the scrubber watch")

    def alarm(self, kind, still_true=False):
        """Open an alarm; unless still_true, its cause goes away (it stays open until acknowledged)."""
        self.hb._set(kind, "FAKE-cause", self.t[0])
        if not still_true:
            self.hb._set(kind, None, self.t[0])

    def test_the_alarm_is_first_on_the_page_and_a_passkey_tap_closes_it(self):
        self.alarm("stop_set")
        st, state, _ = self.door("GET", "/api/state")
        self.assertEqual((state["scrubber"]["alarm"], state["scrubber"]["open"]), (True, ["stop_set"]))
        st, html, _ = self.door("GET", "/")
        self.assertIn(b"<div id=main><div id=watch></div><h2>Waiting for you</h2>", html)
        st, out, _ = self.act(self.a, {"act": "ack_scrubber"})
        self.assertEqual(st, 200, out)
        self.assertEqual(out["closed"], ["stop_set"])
        self.assertFalse(self.door("GET", "/api/state")[1]["scrubber"]["alarm"])
        self.assertRegex(self.ledger_text(), r"scrubber\tack\tstop_set\tpasskey:")

    def test_an_alarm_that_opens_after_the_page_was_drawn_stays_open(self):
        self.alarm("stop_set")
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "ack_scrubber"})
        self.assertEqual(ch["act"]["alarms"], ["stop_set"])
        self.alarm("class_lowered")  # after the challenge
        st, out, _ = self.door("POST", "/api/act", {"act": ch["act"], "credential": self.a.assertion(ch["challenge"])})
        self.assertEqual(st, 200, out)
        self.assertEqual(out["closed"], ["stop_set"])
        self.assertIn("class_lowered", out["still_open"])

    def test_the_list_changed_after_the_challenge_is_refused(self):
        self.alarm("stop_set")
        self.alarm("class_lowered")
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "ack_scrubber"})
        smaller = dict(ch["act"], alarms=["stop_set"])
        st, out, _ = self.door("POST", "/api/act", {"act": smaller, "credential": self.a.assertion(ch["challenge"])})
        self.assertEqual(st, 403)
        self.assertIn("changed", out["error"])
        self.assertEqual(self.door("GET", "/api/state")[1]["scrubber"]["open"], ["class_lowered", "stop_set"])

    def test_a_newer_heartbeat_is_never_made_the_baseline_by_an_older_page(self):
        self.hb.s["last"] = {"received": 100.0, "status": "config_error"}
        self.alarm("stop_set")
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "ack_scrubber"})
        self.assertEqual(ch["act"]["last"], 100.0)
        self.hb.s["last"] = {"received": 200.0, "status": "config_error"}  # the scrubber reported again
        st, out, _ = self.door("POST", "/api/act", {"act": ch["act"], "credential": self.a.assertion(ch["challenge"])})
        self.assertEqual(st, 409)
        self.assertIn("reported again", out["error"])
        self.assertEqual(self.door("GET", "/api/state")[1]["scrubber"]["open"], ["stop_set"])

    def test_wrong_origin_and_replay_are_refused(self):
        self.alarm("stop_set")
        st, out, _ = self.act(self.a, {"act": "ack_scrubber"}, origin="https://keeper.test:8443")
        self.assertEqual(st, 403)
        self.assertIn("origin", out["error"])
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "ack_scrubber"})
        cred = self.a.assertion(ch["challenge"])
        self.assertEqual(self.door("POST", "/api/act", {"act": ch["act"], "credential": cred})[0], 200)
        self.alarm("stop_set")
        st, out, _ = self.door("POST", "/api/act", {"act": ch["act"], "credential": cred})
        self.assertEqual(st, 403)
        self.assertIn("unknown or used challenge", out["error"])

    def test_an_alarm_whose_cause_is_still_true_stays_open(self):
        self.alarm("stop_set", still_true=True)
        st, out, _ = self.act(self.a, {"act": "ack_scrubber"})
        self.assertEqual((st, out["closed"]), (200, []))
        self.assertEqual(out["still_open"], ["stop_set"])

    def test_nothing_to_acknowledge(self):
        st, out, _ = self.door("POST", "/api/challenge", {"act": "ack_scrubber"})
        self.assertEqual(st, 400)


class TestRemovePasskey(DoorBase):
    def setUp(self):
        super().setUp()
        self.a, self.b = Authenticator(), Authenticator("EdDSA")
        self.enrol(self.a, "phone")

    def short(self, auth):
        from webauthn import b64u
        return b64u(auth.cred_id)[:12]

    def test_the_last_passkey_cannot_be_removed(self):
        st, out, _ = self.door("POST", "/api/challenge", {"act": "remove_passkey", "passkey": self.short(self.a)})
        self.assertEqual(st, 409)
        self.assertIn("last passkey", out["error"])

    def test_removed_only_with_another_passkey(self):
        self.enrol(self.b, "yubikey")
        st, out, _ = self.act(self.a, {"act": "remove_passkey", "passkey": self.short(self.a)})
        self.assertEqual(st, 403, "a passkey cannot remove itself")
        self.assertIn("ANOTHER", out["error"])
        st, out, _ = self.act(self.a, {"act": "remove_passkey", "passkey": self.short(self.b)})
        self.assertEqual(st, 200, out)
        names = [k["name"] for k in self.door("GET", "/api/state")[1]["passkeys"]]
        self.assertEqual(names, ["phone"])
        self.assertIn("door\tpasskey-removed\t", self.ledger_text())
        st, out, _ = self.act(self.b, {"act": "approve", "request": self.pending_id(), "choice": "once"})
        self.assertEqual(st, 403, "the removed passkey no longer signs")


if __name__ == "__main__":
    unittest.main()
