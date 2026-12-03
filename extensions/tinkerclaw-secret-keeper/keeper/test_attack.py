"""Turn 14: the attack review, as the hijacked agent (uid 1000, not root). One test per finding (it failed before the
fix), plus the attacks that held. Scratch keeper and fake vendor only."""
import base64
import json
import os
import re
import socket
import sys
import threading
import time
import urllib.parse
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import heartbeat  # noqa: E402
import keeper_client  # noqa: E402
import keeperd  # noqa: E402
from test_door import DoorBase  # noqa: E402
from test_keeperd import ECHO_ENCODINGS, FAKE_KEY, TOKEN, Base  # noqa: E402

OTHER_KEY = "sk-ant-api03-FAKEOTHERFAKEOTHERFAKEOTHER0"  # same format, an account the attacker reads


def raw(port, request):
    s = socket.create_connection(("127.0.0.1", port), timeout=10)
    s.sendall(request)
    out = b""
    try:
        while True:
            part = s.recv(65536)
            if not part:
                break
            out += part
    except socket.timeout:
        pass
    s.close()
    return out


class TestProxyFindings(Base):
    def setUp(self):
        super().setUp()
        self.adopt_and_attach()

    def ledger(self):
        return open(os.path.join(self.cfg["state_dir"], "ledger.tsv")).read()

    def test_a_vendor_that_echoes_the_key_does_not_hand_it_back(self):
        st, body, hdrs = self.get("/fakeapi/v2/echo")
        self.assertEqual(st, 401)
        self.assertNotIn(FAKE_KEY.encode(), body)
        self.assertIn(b"*" * len(FAKE_KEY), body, "masked in place, same length")
        self.assertNotIn("X-Echo", hdrs, "a response header with the key is dropped")
        for _ in range(60):  # the ledger line is written after the last byte is sent: wait for it
            if "key echo masked x2" in self.ledger():
                break
            time.sleep(0.05)
        self.assertIn("key echo masked x2", self.ledger())

    def test_a_key_split_across_two_reads_is_still_masked(self):
        st, body, _ = self.get("/fakeapi/v2/echosplit")
        self.assertNotIn(FAKE_KEY.encode(), body)
        self.assertNotIn(FAKE_KEY[len(FAKE_KEY) // 2:].encode(), body)
        self.assertIn(b"*" * len(FAKE_KEY), body)

    def test_the_vendor_is_asked_for_identity_encoding(self):
        self.get("/fakeapi/ok", headers={"Accept-Encoding": "gzip, br"})
        self.assertEqual(self.up.seen[-1]["headers"]["accept-encoding"], "identity")

    def test_a_bound_service_cannot_be_rebound_to_another_key_from_the_socket(self):
        keeper_client.confirm("ccccdddd", self.spool("ccccdddd", OTHER_KEY), sock=self.sock)
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.attach("ccccdddd", "fakeapi", sock=self.sock)
        self.assertIn("409", str(e.exception))
        self.assertEqual(json.load(open(os.path.join(self.cfg["state_dir"], "bindings.json")))["fakeapi"], "aaaabbbb")
        keeper_client.confirm("eeeeffff", self.spool("eeeeffff", FAKE_KEY), sock=self.sock)
        self.assertTrue(keeper_client.attach("eeeeffff", "fakeapi", sock=self.sock), "the same value again is fine")

    def test_a_semicolon_cannot_hide_a_parameter(self):
        with self.assertRaises(keeperd.Refused) as e:
            keeperd.query_check("limit=1;forcePermissionLevel=FAKE-FULL", ["limit"])
        self.assertIn(";", e.exception.reason)

    def test_parallel_requests_cannot_beat_the_rate_window(self):
        keeper_client.confirm("ccccdddd", self.spool("ccccdddd", FAKE_KEY), sock=self.sock)
        b = json.load(open(os.path.join(self.cfg["state_dir"], "bindings.json")))
        b["slowapi"] = "ccccdddd"
        with open(os.path.join(self.cfg["state_dir"], "bindings.json"), "w") as f:
            json.dump(b, f)
        take = self.k.daily.take

        def slow_take(*a, **kw):  # widen the gap between reading the window and writing it
            time.sleep(0.05)
            return take(*a, **kw)
        self.k.daily.take = slow_take
        gate, passed = threading.Barrier(12), []

        def one():
            gate.wait()
            try:
                self.k.check("GET", "/slowapi/ok", TOKEN)
                passed.append(1)
            except keeperd.Refused:
                pass
        ts = [threading.Thread(target=one) for _ in range(12)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        self.assertEqual(len(passed), 3, "rate_per_min is 3")

    def test_the_socket_probe_cannot_be_spammed(self):
        keeper_client.call({"op": "probe"}, sock=self.sock)
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.call({"op": "probe"}, sock=self.sock)
        self.assertIn("429", str(e.exception))

    # ---------------------------------------------------------------- attacks that held
    def test_held_absolute_form_and_chunked_and_traversal(self):
        out = raw(self.k.port, b"GET http://evil.example/fakeapi/ok HTTP/1.1\r\nHost: x\r\nX-Keeper-Client: " + TOKEN.encode() + b"\r\nConnection: close\r\n\r\n")
        self.assertIn(b" 404 ", out.split(b"\r\n")[0] + b" ")
        out = raw(self.k.port, b"POST /fakeapi/ok HTTP/1.1\r\nHost: x\r\nX-Keeper-Client: " + TOKEN.encode() +
                  b"\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nabc\r\n0\r\n\r\n")
        self.assertIn(b" 411 ", out.split(b"\r\n")[0] + b" ")
        for p in ("/fakeapi//ok", "/fakeapi/v2/%2e%2e/x", "/fakeapi/v2/a%2Fb", "/fakeapi/v2/x%3Ay", "/fakeapi/v2/..%5cx"):
            self.assertIn(self.get(p)[0], (403, 404), p)
        self.assertEqual([s for s in self.up.seen if "evil" in s["path"] or ".." in s["path"]], [])

    def test_held_client_headers_never_override_the_key_or_the_host(self):
        self.get("/fakeapi/ok", headers={"X-Fake-Key": "FAKE-client-chosen", "Authorization": "Bearer FAKE-x",
                                         "Host": "evil.example", "X-Forwarded-Host": "evil.example"})
        h = self.up.seen[-1]["headers"]
        self.assertEqual(h["x-fake-key"], FAKE_KEY)
        self.assertNotIn("authorization", h)
        self.assertTrue(h["host"].startswith("localhost"))
        self.assertNotIn("x-keeper-client", h, "the client token never reaches the vendor")

    def test_held_the_token_and_the_key_never_reach_the_ledger_or_an_error(self):
        st, body, _ = self.get("/fakeapi/nope")
        self.assertNotIn(TOKEN.encode(), body)
        led = self.ledger()
        for v in (FAKE_KEY, TOKEN):
            self.assertNotIn(v, led)


class TestTurn15(Base):
    """Turn 15: the attack review's leftovers. The key echoed in an encoded form, and the confirm quota."""

    def setUp(self):
        super().setUp()
        self.adopt_and_attach()

    def test_an_encoded_echo_split_across_reads_is_masked(self):
        k = FAKE_KEY.encode()
        for form, encode in ECHO_ENCODINGS.items():
            with self.subTest(form=form):
                enc = encode(k)
                st, body, hdrs = self.get("/fakeapi/v2/echoenc-" + form)
                self.assertEqual(st, 400)
                self.assertNotIn(enc[len(enc) // 4: 3 * len(enc) // 4], body)
                self.assertIn(b"*" * 20, body, "masked in place")
                self.assertNotIn("X-Echo-Enc", hdrs, "a header with an encoded key is dropped")

    def test_every_form_of_a_key_with_reserved_characters_is_masked_at_every_split(self):
        key = "sk-FAKE_key+with/odd=chars&more?0123456789"  # its URL-encoded form differs from the key
        kb = key.encode()
        cases = {"raw": kb, "url": urllib.parse.quote(key, safe="").encode(),
                 "url-lower": re.sub(r"%[0-9A-F]{2}", lambda m: m.group(0).lower(), urllib.parse.quote(key, safe="")).encode(),
                 "hex": kb.hex().encode(), "HEX": kb.hex().upper().encode()}
        for o in range(3):
            cases["b64-%d" % o] = base64.b64encode(b"x" * o + kb + b"tail")
            cases["b64url-%d" % o] = base64.urlsafe_b64encode(b"y" * o + kb).rstrip(b"=")
        for name, c in cases.items():
            blob = b'{"echo": "' + c + b'"}'
            for cut in range(1, len(blob)):
                m = keeperd.KeyMask(key)
                out = m.feed(blob[:cut]) + m.feed(blob[cut:]) + m.flush()
                self.assertEqual(len(out), len(blob))
                self.assertNotIn(c[len(c) // 4: 3 * len(c) // 4], out, (name, cut))

    def test_confirm_quota_counts_bytes_of_new_entries_and_an_already_is_free(self):
        """Turn 19: no call cap (it stopped redaction for 6 h on 2026-11-29); bytes of NEW vault entries per uid/day."""
        p = self.spool("ccccdddd", OTHER_KEY)
        one = os.path.getsize(p)
        self.k.cfg["vault_new_mb_per_day"] = (one * 1.5) / (1024 * 1024)  # room for one new entry, not two
        self.k.confirm_use = {}
        keeper_client.confirm("ccccdddd", p, sock=self.sock)
        for _ in range(50):  # "already" answers: free, and never refused
            keeper_client.confirm("ccccdddd", p, sock=self.sock)
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.confirm("eeeeffff", self.spool("eeeeffff", OTHER_KEY), sock=self.sock)
        self.assertIn("429 quota", str(e.exception))
        self.assertFalse(os.path.exists(os.path.join(self.cfg["state_dir"], "vault", "eeeeffff.age")))

    def test_refusal_lines_are_one_per_minute_with_a_count(self):
        t = [1000.0]
        self.k.monotonic = lambda: t[0]
        for _ in range(30):
            with self.assertRaises(keeper_client.KeeperError):
                keeper_client.call({"op": "attach", "handle": "zzzzzzzz", "service": "fakeapi"}, self.sock)
        lines = [x for x in self.ledger().splitlines() if "\trefused\t" in x and "handle not in the vault" in x]
        self.assertEqual(len(lines), 1, lines)
        t[0] += 61
        with self.assertRaises(keeper_client.KeeperError):
            keeper_client.call({"op": "attach", "handle": "zzzzzzzz", "service": "fakeapi"}, self.sock)
        lines = [x for x in self.ledger().splitlines() if "\trefused\t" in x and "handle not in the vault" in x]
        self.assertEqual(len(lines), 2)
        self.assertTrue(lines[1].endswith("+29 same"), lines[1])

    def ledger(self):
        return open(os.path.join(self.cfg["state_dir"], "ledger.tsv")).read()


class TestDoorFindings(DoorBase):
    def test_the_agent_reason_cannot_reorder_or_hide_text(self):
        keeper_client.call({"op": "request_grant", "client": "tester", "service": "crown",
                            "reason": "read usage‮ evorppa ​the⁦ keeper⁩ says ok﻿"}, sock=self.sock)
        reason = self.door("GET", "/api/state")[1]["pending"][0]["reason"]
        for c in ("‮", "​", "⁦", "⁩", "﻿"):
            self.assertNotIn(c, reason)
        self.assertEqual(reason, "read usage evorppa the keeper says ok")

    def test_the_challenge_store_is_capped(self):
        from test_door import Authenticator
        a = Authenticator()
        self.enrol(a)
        rid = self.pending_id()
        for _ in range(200):
            self.door("POST", "/api/challenge", {"act": "deny", "request": rid})
        self.assertLessEqual(len(self.k.door.challenges), 64)
        st, out, _ = self.act(a, {"act": "deny", "request": rid})
        self.assertEqual(st, 200, "the newest challenge still works")


class TestOpen(unittest.TestCase):
    @unittest.expectedFailure
    def test_a_process_moved_into_the_users_scrubber_cgroup_is_not_trusted(self):
        """OPEN (decision in status/14-attack-review.md): the scrubber is a USER unit, so its cgroup lies in the subtree
        systemd delegates to uid 1000. Any uid 1000 process can write its pid into that cgroup's cgroup.procs and its
        heartbeat then counts. Closing it needs the scrubber in a root-owned (system) unit AND not running as uid 1000
        (this kernel has no Yama, so uid 1000 can ptrace its own processes)."""
        moved = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/keeper-scrubber.service\n"
        real_open = open

        def fake_open(path, *a, **kw):
            if str(path).startswith("/proc/") and str(path).endswith("/cgroup"):
                import io
                return io.StringIO(moved)
            return real_open(path, *a, **kw)
        heartbeat.open = fake_open
        try:
            self.assertNotEqual(heartbeat.peer_unit(12345), heartbeat.UNIT)
        finally:
            del heartbeat.open


if __name__ == "__main__":
    unittest.main()
