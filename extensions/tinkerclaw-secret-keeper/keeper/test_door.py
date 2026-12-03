"""The Door on scratch (turn 10): a software authenticator (cryptography, attestation "none"), a real keeperd with the
Door on, a fake HTTPS vendor behind a Tier B service. Never the live /etc/keeper, /var/lib/keeper or /run/keeper."""
import hashlib
import http.client
import json
import os
import re
import struct
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import keeper_client  # noqa: E402
import keeperd  # noqa: E402
import webauthn  # noqa: E402
from cryptography.hazmat.primitives import hashes, serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, padding, rsa  # noqa: E402
from test_keeperd import FAKE_KEY, TOKEN, Base  # noqa: E402

RP = "keeper.test"
ORIGIN = "https://keeper.test:8447"
FAKE_CROWN = "sk-ant-api03-FAKECROWNFAKECROWNFAKECROWN0"


def cbor(v):
    """Just enough CBOR encoding for an attestation object and a COSE key (test side)."""
    def head(major, n):
        if n < 24:
            return bytes([major << 5 | n])
        for info, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
            if n < 1 << (8 * size):
                return bytes([major << 5 | info]) + n.to_bytes(size, "big")
    if isinstance(v, bool):
        return b"\xf5" if v else b"\xf4"
    if isinstance(v, int):
        return head(0, v) if v >= 0 else head(1, -1 - v)
    if isinstance(v, bytes):
        return head(2, len(v)) + v
    if isinstance(v, str):
        return head(3, len(v.encode())) + v.encode()
    if isinstance(v, dict):
        return head(5, len(v)) + b"".join(cbor(k) + cbor(x) for k, x in v.items())
    raise TypeError(v)


class Authenticator:
    """A software passkey. alg: ES256 | EdDSA | RS256."""

    def __init__(self, alg="ES256", counting=True):
        self.alg, self.counting, self.counter = alg, counting, 0
        self.cred_id = os.urandom(20)
        if alg == "ES256":
            self.key = ec.generate_private_key(ec.SECP256R1())
            n = self.key.public_key().public_numbers()
            self.cose = {1: 2, 3: -7, -1: 1, -2: n.x.to_bytes(32, "big"), -3: n.y.to_bytes(32, "big")}
        elif alg == "EdDSA":
            self.key = ed25519.Ed25519PrivateKey.generate()
            raw = self.key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
            self.cose = {1: 1, 3: -8, -1: 6, -2: raw}
        else:
            self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            n = self.key.public_key().public_numbers()
            self.cose = {1: 3, 3: -257, -1: n.n.to_bytes(256, "big"), -2: n.e.to_bytes(3, "big")}

    def sign(self, data):
        if self.alg == "ES256":
            return self.key.sign(data, ec.ECDSA(hashes.SHA256()))
        if self.alg == "EdDSA":
            return self.key.sign(data)
        return self.key.sign(data, padding.PKCS1v15(), hashes.SHA256())

    def cdj(self, kind, challenge, origin):
        return json.dumps({"type": kind, "challenge": challenge, "origin": origin, "crossOrigin": False}).encode()

    def register(self, challenge, rp=RP, origin=ORIGIN, flags=0x45):
        ad = hashlib.sha256(rp.encode()).digest() + bytes([flags]) + struct.pack(">I", 0) + bytes(16) \
            + struct.pack(">H", len(self.cred_id)) + self.cred_id + cbor(self.cose)
        att = cbor({"fmt": "none", "attStmt": {}, "authData": ad})
        return {"id": webauthn.b64u(self.cred_id), "clientDataJSON": webauthn.b64u(self.cdj("webauthn.create", challenge, origin)),
                "attestationObject": webauthn.b64u(att)}

    def assertion(self, challenge, rp=RP, origin=ORIGIN, flags=0x05, counter=None):
        if counter is None:
            if self.counting:
                self.counter += 1
            counter = self.counter
        ad = hashlib.sha256(rp.encode()).digest() + bytes([flags]) + struct.pack(">I", counter)
        cdj = self.cdj("webauthn.get", challenge, origin)
        return {"id": webauthn.b64u(self.cred_id), "clientDataJSON": webauthn.b64u(cdj), "authenticatorData": webauthn.b64u(ad),
                "signature": webauthn.b64u(self.sign(ad + hashlib.sha256(cdj).digest()))}


class DoorBase(Base):
    def setUp(self):
        super().setUp()
        self.k.stop()
        self.cfg.update(door_enabled=True, door_port=0, door_rp_id=RP, door_origin=ORIGIN)
        self.k = keeperd.Keeper(self.cfg).start()
        self.t = [1_900_000_000.0]
        self.k.door.clock = lambda: self.t[0]
        # a value bound to the Tier B service "crown" (root import does this live; attach refuses Tier B)
        self.adopt_and_attach()
        keeper_client.confirm("ccccdddd", self.spool("ccccdddd", FAKE_CROWN), sock=self.sock)
        b = json.load(open(os.path.join(self.cfg["state_dir"], "bindings.json")))
        b["crown"] = "ccccdddd"
        with open(os.path.join(self.cfg["state_dir"], "bindings.json"), "w") as f:
            json.dump(b, f)
        self.up.expected = FAKE_CROWN

    def door(self, method, path, body=None):
        c = http.client.HTTPConnection("127.0.0.1", self.k.door.port, timeout=30)
        data = json.dumps(body).encode() if body is not None else None
        c.request(method, path, body=data, headers={"Content-Type": "application/json"} if data else {})
        r = c.getresponse()
        raw = r.read()
        hdrs = dict(r.getheaders())
        c.close()
        try:
            return r.status, json.loads(raw), hdrs
        except ValueError:
            return r.status, raw, hdrs

    def enrol(self, auth, name="phone"):
        token = self.k.door.enrol_token(self.t[0], "root")
        st, opts, _ = self.door("POST", "/api/enrol/options", {"token": token})
        self.assertEqual(st, 200, opts)
        st, out, _ = self.door("POST", "/api/enrol/finish", {"token": token, "name": name, "credential": auth.register(opts["challenge"])})
        self.assertEqual(st, 200, out)
        return token

    def call_crown(self):
        return self.get("/crown/ok")

    def pending_id(self):
        st, body, _ = self.call_crown()
        self.assertEqual(st, 403)
        return json.loads(body)["request"]

    def act(self, auth, body, **kw):
        st, ch, _ = self.door("POST", "/api/challenge", body)
        self.assertEqual(st, 200, ch)
        return self.door("POST", "/api/act", {"act": ch["act"], "credential": auth.assertion(ch["challenge"], **kw)})

    def ledger_text(self):
        return open(os.path.join(self.cfg["state_dir"], "ledger.tsv")).read()


class TestGrants(DoorBase):
    def test_refusal_names_the_request_and_the_door(self):
        st, body, _ = self.call_crown()
        out = json.loads(body)
        self.assertEqual(st, 403)
        self.assertEqual(set(out), {"error", "request", "door"})
        self.assertEqual(out["door"], ORIGIN)
        self.assertRegex(out["request"], r"^[a-z2-7]{8}$")
        self.assertEqual(self.pending_id(), out["request"], "the same call again is the same request, counted")
        p = json.load(open(os.path.join(self.cfg["state_dir"], "pending.json")))[out["request"]]
        self.assertEqual((p["count"], p["action"]), (2, "GET /ok"))
        self.assertEqual([s for s in self.up.seen if s["path"] == "/ok"], [], "nothing reached the vendor")

    def test_approve_once_passes_one_call_then_refuses(self):
        a = Authenticator()
        self.enrol(a)
        rid = self.pending_id()
        st, out, _ = self.act(a, {"act": "approve", "request": rid, "choice": "once"})
        self.assertEqual(st, 200, out)
        st, _, _ = self.call_crown()
        self.assertEqual(st, 200)
        self.assertEqual(self.up.seen[-1]["headers"]["x-fake-key"], FAKE_CROWN)
        st, body, _ = self.call_crown()
        self.assertEqual(st, 403, "a once grant is used up")
        self.assertNotEqual(json.loads(body)["request"], rid, "a new request is opened")

    def test_hours_grant_ends_on_time(self):
        a = Authenticator()
        self.enrol(a)
        st, out, _ = self.act(a, {"act": "approve", "request": self.pending_id(), "choice": "hours", "hours": 2})
        self.assertEqual(st, 200, out)
        self.assertEqual(self.call_crown()[0], 200)
        self.t[0] += 2 * 3600 - 5
        self.assertEqual(self.call_crown()[0], 200)
        self.t[0] += 10
        self.assertEqual(self.call_crown()[0], 403)
        st, state, _ = self.door("GET", "/api/state")
        self.assertEqual([g["state"] for g in state["grants"]], ["expired"])

    def test_revoke_and_deny(self):
        a = Authenticator()
        self.enrol(a)
        st, out, _ = self.act(a, {"act": "approve", "request": self.pending_id(), "choice": "forever"})
        gid = out["grant"]
        self.assertEqual(self.call_crown()[0], 200)
        st, out, _ = self.act(a, {"act": "revoke", "grant": gid})
        self.assertEqual(st, 200, out)
        rid = self.pending_id()
        st, out, _ = self.act(a, {"act": "deny", "request": rid})
        self.assertEqual(st, 200, out)
        st, state, _ = self.door("GET", "/api/state")
        self.assertEqual(state["pending"], [])
        self.assertEqual(state["grants"][0]["state"], "revoked")
        led = self.ledger_text()
        for word in ("\tdoor\trequest\t", "\tdoor\tapprove\t", "\tdoor\tuse\t", "\tdoor\trevoke\t", "\tdoor\tdeny\t", "\tdoor\tenrol\t"):
            self.assertIn(word.lstrip("\t"), led)

    def test_request_grant_from_the_socket_with_the_agent_reason(self):
        a = Authenticator()
        self.enrol(a)
        out = keeper_client.call({"op": "request_grant", "client": "tester", "service": "crown", "reason": "need usage\x1b[31m for the report"}, sock=self.sock)
        st, state, _ = self.door("GET", "/api/state")
        p = state["pending"][0]
        self.assertEqual((p["id"], p["action"], p["reason"]), (out["request"], "*", "need usage [31m for the report"))
        self.assertEqual(p["facts"]["tier"], "B")
        self.assertEqual(p["facts"]["key_name"], "(none bound)", "crown was bound by hand, no env name")
        self.act(a, {"act": "approve", "request": out["request"], "choice": "once"})
        self.assertEqual(self.call_crown()[0], 200, "a '*' grant covers any catalogue call")
        with self.assertRaises(keeper_client.KeeperError):
            keeper_client.call({"op": "request_grant", "client": "tester", "service": "fakeapi"}, sock=self.sock)  # Tier A needs no grant

    def test_the_queue_is_capped_per_client(self):
        self.k.door.cfg["door_pending_cap"] = 1
        keeper_client.call({"op": "request_grant", "client": "tester", "service": "crown"}, sock=self.sock)
        with self.assertRaises(keeper_client.KeeperError):
            keeper_client.call({"op": "request_grant", "client": "tester", "service": "crown", "method": "GET", "path": "/ok"}, sock=self.sock)

    def test_every_algorithm(self):
        for alg in ("EdDSA", "RS256"):
            a = Authenticator(alg)
            self.enrol(a, alg)
            st, out, _ = self.act(a, {"act": "approve", "request": self.pending_id(), "choice": "once"})
            self.assertEqual(st, 200, (alg, out))
            self.assertEqual(self.call_crown()[0], 200)

    def test_enrol_start_command_prints_an_address_the_door_accepts(self):
        import contextlib
        import io
        import door
        cfgp = os.path.join(self.tmp, "keeperd.json")
        with open(cfgp, "w") as f:
            json.dump({k: v for k, v in self.cfg.items() if k in keeperd.DEFAULTS}, f)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(door.main(["enrol-start", "--config", cfgp]), 0)
        token = re.search(r"/enrol#t=([A-Za-z0-9_-]+)", buf.getvalue()).group(1)
        self.t[0] = __import__("time").time()  # the command used the real clock
        a = Authenticator("EdDSA")
        st, opts, _ = self.door("POST", "/api/enrol/options", {"token": token})
        self.assertEqual(st, 200, opts)
        st, out, _ = self.door("POST", "/api/enrol/finish", {"token": token, "name": "yubikey", "credential": a.register(opts["challenge"])})
        self.assertEqual((st, out["alg"]), (200, "EdDSA"))
        self.assertIn("door\tenrol-start\troot", self.ledger_text())

    def test_no_value_in_any_output(self):
        a = Authenticator()
        self.enrol(a)
        self.act(a, {"act": "approve", "request": self.pending_id(), "choice": "once"})
        self.call_crown()
        _, state, _ = self.door("GET", "/api/state")
        text = json.dumps(state) + self.ledger_text()
        for n in ("grants", "pending", "passkeys", "door-enrol"):
            text += open(os.path.join(self.cfg["state_dir"], n + ".json")).read()
        for v in (FAKE_CROWN, FAKE_KEY, TOKEN):
            self.assertNotIn(v, text)

    def test_the_page_is_self_contained_with_a_strict_csp(self):
        st, html, h = self.door("GET", "/")
        self.assertEqual(st, 200)
        csp = h["Content-Security-Policy"]
        self.assertIn("default-src 'none'", csp)
        self.assertNotIn("unsafe", csp)
        self.assertEqual(h["X-Frame-Options"], "DENY")
        self.assertIsNone(re.search(rb"(src|href)=['\"]?https?:", html), "no outside asset")
        script = re.search(rb"<script>(.*)</script>", html, re.S).group(1)
        import base64
        self.assertIn("'sha256-%s'" % base64.b64encode(hashlib.sha256(script).digest()).decode(), csp)
        self.assertNotIn(b"innerHTML", html, "texts are drawn with textContent")


class TestRefusals(DoorBase):
    def setUp(self):
        super().setUp()
        self.a = Authenticator()
        self.enrol(self.a)
        self.rid = self.pending_id()
        self.body = {"act": "approve", "request": self.rid, "choice": "once"}

    def assertRefused(self, res, word):
        st, out, _ = res
        self.assertEqual(st, 403, out)
        self.assertIn(word, out["error"])
        self.assertEqual(self.call_crown()[0], 403, "no grant was made")

    def test_wrong_origin(self):
        """A correct signature made on another origin (Tinker on :8443 shares the RP ID) is refused."""
        self.assertRefused(self.act(self.a, self.body, origin="https://keeper.test:8443"), "origin")

    def test_wrong_rp_id(self):
        self.assertRefused(self.act(self.a, self.body, rp="evil.test"), "rp id")

    def test_replayed_challenge(self):
        st, ch, _ = self.door("POST", "/api/challenge", self.body)
        cred = self.a.assertion(ch["challenge"])
        self.assertEqual(self.door("POST", "/api/act", {"act": ch["act"], "credential": cred})[0], 200)
        self.k.door.load("pending")  # a fresh request for the replay to aim at
        res = self.door("POST", "/api/act", {"act": ch["act"], "credential": cred})
        self.assertEqual(res[0], 403)
        self.assertIn("unknown or used challenge", res[1]["error"])

    def test_expired_challenge(self):
        st, ch, _ = self.door("POST", "/api/challenge", self.body)
        self.t[0] += 121
        self.assertRefused(self.door("POST", "/api/act", {"act": ch["act"], "credential": self.a.assertion(ch["challenge"])}), "expired")

    def test_user_verified_flag_missing(self):
        self.assertRefused(self.act(self.a, self.body, flags=0x01), "user verified")

    def test_user_present_flag_missing(self):
        self.assertRefused(self.act(self.a, self.body, flags=0x04), "user present")

    def test_counter_stepping_back(self):
        self.a.counter = 10
        self.assertEqual(self.act(self.a, {"act": "deny", "request": self.rid})[0], 200)
        self.rid = self.pending_id()
        self.body["request"] = self.rid
        self.assertRefused(self.act(self.a, self.body, counter=7), "counter")

    def test_unknown_passkey(self):
        self.assertRefused(self.act(Authenticator(), self.body), "unknown passkey")

    def test_choice_changed_after_the_challenge(self):
        st, ch, _ = self.door("POST", "/api/challenge", self.body)
        changed = dict(ch["act"], choice="forever", ends=None)
        self.assertRefused(self.door("POST", "/api/act", {"act": changed, "credential": self.a.assertion(ch["challenge"])}), "changed")

    def test_end_time_changed_after_the_challenge(self):
        st, ch, _ = self.door("POST", "/api/challenge", dict(self.body, choice="hours", hours=1))
        changed = dict(ch["act"], ends=ch["act"]["ends"] + 3600 * 100)
        self.assertRefused(self.door("POST", "/api/act", {"act": changed, "credential": self.a.assertion(ch["challenge"])}), "changed")

    def test_bad_signature(self):
        st, ch, _ = self.door("POST", "/api/challenge", self.body)
        cred = self.a.assertion(ch["challenge"])
        sig = bytearray(webauthn.unb64u(cred["signature"]))
        sig[-1] ^= 1
        cred["signature"] = webauthn.b64u(bytes(sig))
        self.assertRefused(self.door("POST", "/api/act", {"act": ch["act"], "credential": cred}), "signature")

    def test_second_enrolment_without_an_assertion(self):
        b = Authenticator()
        st, out, _ = self.door("POST", "/api/enrol/options", {"token": "made-up-by-jarvis"})
        self.assertEqual(st, 403)
        token = self.k.door.enrol_token(self.t[0], "root")
        st, opts, _ = self.door("POST", "/api/enrol/options", {"token": token})
        self.assertEqual(self.door("POST", "/api/enrol/finish", {"token": token, "credential": b.register(opts["challenge"])})[0], 200)
        st, out, _ = self.door("POST", "/api/enrol/options", {"token": token})
        self.assertEqual((st, out["error"]), (403, "unknown or used enrolment address"), "the address is single use")
        # the passkey way: an assertion from an enrolled passkey gives a one-time address
        st, out, _ = self.act(self.a, {"act": "add_passkey"})
        self.assertEqual(st, 200)
        self.assertTrue(out["enrol"].startswith(ORIGIN + "/enrol#t="))

    def test_expired_enrolment_address(self):
        token = self.k.door.enrol_token(self.t[0], "root")
        self.t[0] += 601
        st, out, _ = self.door("POST", "/api/enrol/options", {"token": token})
        self.assertEqual((st, out["error"]), (403, "enrolment address expired"))

    def test_registration_from_another_origin(self):
        token = self.k.door.enrol_token(self.t[0], "root")
        st, opts, _ = self.door("POST", "/api/enrol/options", {"token": token})
        st, out, _ = self.door("POST", "/api/enrol/finish", {"token": token, "credential": Authenticator().register(opts["challenge"], origin="https://keeper.test:8443")})
        self.assertEqual(st, 403)
        self.assertIn("origin", out["error"])


if __name__ == "__main__":
    unittest.main()
