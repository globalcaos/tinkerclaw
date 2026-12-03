"""Turn 16: one identity per program, whitelisted one at a time at the Door (or by root). Scratch keeper and fake
vendor only. Tests run as uid 1000, so root's side is called in-process with uid 0 and refused over the socket."""
import http.client
import json
import os
import socket
import subprocess
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import keeper_client  # noqa: E402
import keeperd  # noqa: E402
import programs  # noqa: E402
from test_door import Authenticator, DoorBase  # noqa: E402
from test_keeperd import FAKE_KEY, TOKEN, Base  # noqa: E402

GW = {"fakeapi": {"routes": ["GET /ok", "POST /ok"], "daily_max": 3}}


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=30)
        self.unix_path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(30)
        self.sock.connect(self.unix_path)


class ProgBase(Base):
    def setUp(self):
        super().setUp()
        self.adopt_and_attach()

    def admin(self, **req):
        return self.k.rpc(dict(req, op="program_admin"), 0)

    def add(self, name="gateway", services=None, **kw):
        out = self.admin(do="add", name=name, services=services or GW, **kw)
        self.assertNotIn("token", {k for k in out if k != "token_file"})
        return open(out["token_file"]).read().strip()

    def call(self, token, path="/fakeapi/ok", method="GET"):
        return self.get(path, method, headers={"X-Keeper-Client": token}, body=b"{}" if method == "POST" else None)

    def ucall(self, token, path="/fakeapi/ok"):
        c = UnixHTTP(self.k.cfg["proxy_socket"])
        c.request("GET", path, headers={"X-Keeper-Client": token})
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, data

    def ledger(self):
        for _ in range(40):  # the proxy writes its line after the last byte
            time.sleep(0.05)
        return open(os.path.join(self.cfg["state_dir"], "ledger.tsv")).read()


class TestPrograms(ProgBase):
    def test_a_program_passes_its_list_and_is_refused_outside_it(self):
        tok = self.add()
        self.assertEqual(self.call(tok)[0], 200)
        self.assertEqual(self.call(tok, method="POST")[0], 200)
        st, body, _ = self.call(tok, "/fakeapi/v2/items")
        self.assertEqual(st, 403)
        self.assertIn(b"outside this program's list", body)
        st, body, _ = self.call(tok, "/slowapi/ok")
        self.assertEqual(st, 403, "a service the program does not list")
        led = self.ledger()
        self.assertIn("\thttp\tgateway\tfakeapi\tGET\t/ok\t200\t", led)
        self.assertIn("\thttp\t-\t-\tGET\t-\t403\t0\toutside this program's list", led)
        self.assertNotIn(tok, led)

    def test_the_legacy_token_still_works_beside_programs(self):
        self.add()
        self.assertEqual(self.get("/fakeapi/v2/items")[0], 200, "the shared jarvis-style token keeps every route")

    def test_a_suspended_program_is_refused_at_once_and_resumes(self):
        tok = self.add()
        self.admin(do="suspend", name="gateway")
        st, body, _ = self.call(tok)
        self.assertEqual((st, b"program suspended" in body), (403, True))
        self.admin(do="resume", name="gateway")
        self.assertEqual(self.call(tok)[0], 200)

    def test_a_removal_ends_the_token_and_deletes_its_file(self):
        out = self.admin(do="add", name="gateway", services=GW)
        tok = open(out["token_file"]).read().strip()
        self.admin(do="remove", name="gateway")
        self.assertEqual(self.call(tok)[0], 401)
        self.assertFalse(os.path.exists(out["token_file"]))

    def test_the_programs_own_daily_ceiling(self):
        tok = self.add()
        for _ in range(3):
            self.assertEqual(self.call(tok)[0], 200)
        self.assertEqual(self.call(tok)[0], 429)
        self.assertEqual(self.get("/fakeapi/ok")[0], 200, "another identity on the same service is not affected")

    def test_a_list_must_be_catalogue_routes(self):
        for bad in ({"fakeapi": {"routes": ["DELETE /ok"]}}, {"nosuch": {"routes": ["GET /ok"]}}, {"fakeapi": {"routes": []}},
                    {"fakeapi": {"routes": ["GET /ok"], "daily_max": 0}}):
            with self.assertRaises(keeperd.Refused):
                self.admin(do="add", name="bad", services=bad)
        with self.assertRaises(keeperd.Refused):
            self.admin(do="add", name="tester", services=GW)  # the legacy client's name

    def test_whoami_names_the_identity_only(self):
        tok = self.add()
        c = http.client.HTTPConnection("127.0.0.1", self.k.port, timeout=10)
        c.request("GET", "/whoami", headers={"X-Keeper-Client": tok})
        out = json.loads(c.getresponse().read())
        self.assertEqual((out["client"], out["program"], out["services"]), ("gateway", True, ["fakeapi"]))

    def test_the_token_file_and_the_store(self):
        out = self.admin(do="add", name="gateway", services=GW)
        tok = open(out["token_file"]).read().strip()
        self.assertEqual(os.stat(out["token_file"]).st_mode & 0o777, 0o400)
        store = open(os.path.join(self.cfg["state_dir"], "programs.json")).read()
        self.assertNotIn(tok, store)
        listing = json.dumps(self.admin(do="list"))
        self.assertNotIn(tok, listing)
        self.assertNotIn("token_sha256", listing)
        self.assertNotIn(tok, json.dumps(self.k.rpc({"op": "status"}, os.getuid())))

    def test_root_only_over_the_socket_and_the_cli_reaches_it(self):
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.call({"op": "program_admin", "do": "list"}, self.sock)
        self.assertIn("403", str(e.exception))
        r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "keeper-program.py"), "--socket", self.sock, "list"],
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 1)
        self.assertIn("root's or the Door's", r.stdout)


class TestUnixSocket(ProgBase):
    def test_evidence_and_uid_on_the_unix_socket(self):
        tok = self.add()
        st, _ = self.ucall(tok)
        self.assertEqual(st, 200)
        led = self.ledger()
        line = [x for x in led.splitlines() if "\tgateway\tfakeapi\tGET\t/ok\t200" in x][-1]
        self.assertIn("via=unix uid=%d unit=" % os.getuid(), line)
        self.assertIn("exe=", line)

    def test_a_pinned_program_needs_the_unix_socket_and_a_matching_caller(self):
        with open("/proc/self/cgroup") as f:
            unit = f.read().strip().split("\n")[-1].split("::", 1)[-1].rsplit("/", 1)[-1]
        tok = self.add(pin={"unit": unit})
        self.assertEqual(self.call(tok)[0], 403, "the loopback port has no caller to check")
        self.assertEqual(self.ucall(tok)[0], 200)
        self.admin(do="set", name="gateway", services=GW, pin={"unit": "someone-else.service"})
        st, body = self.ucall(tok)
        self.assertEqual((st, b"pin" in body), (403, True))

    def test_another_uid_on_the_unix_socket_is_refused(self):
        tok = self.add(uid=os.getuid() + 4242)
        st, body = self.ucall(tok)
        self.assertEqual((st, b"another uid" in body), (403, True))


class TestDoorPrograms(DoorBase):
    def setUp(self):
        super().setUp()
        self.auth = Authenticator()
        self.enrol(self.auth)

    def ask(self, services=None, name="speech"):
        return keeper_client.call({"op": "request_program", "name": name, "services": services or GW,
                                   "reason": "the speech scripts need transcription"}, self.sock)["request"]

    def test_a_request_shows_plain_words_and_approval_creates_the_program(self):
        rid = self.ask()
        st, state, _ = self.door("GET", "/api/state")
        r = [x for x in state["program_requests"] if x["id"] == rid][0]
        self.assertIn("Create the program speech", r["what"][0])
        self.assertIn("GET /ok", r["what"][1])
        self.assertIn("at most 3 calls a day", r["what"][1])
        self.assertEqual(r["reason"], "the speech scripts need transcription")
        st, out, _ = self.act(self.auth, {"act": "request_approve", "request": rid})
        self.assertEqual(st, 200, out)
        tok = open(out["token_file"]).read().strip()
        self.assertEqual(self.get("/fakeapi/ok", headers={"X-Keeper-Client": tok})[0], 200)
        st, page, _ = self.door("GET", "/")
        st, state, _ = self.door("GET", "/api/state")
        for text in (json.dumps(state), page.decode() if isinstance(page, bytes) else json.dumps(page), self.ledger_text(), json.dumps(out)):
            self.assertNotIn(tok, text)
        self.assertEqual([p["name"] for p in state["programs"]], ["speech"])
        self.assertNotIn("token_sha256", json.dumps(state))

    def test_the_list_changed_after_the_challenge_is_refused(self):
        rid = self.ask()
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "request_approve", "request": rid})
        wider = dict(ch["act"])
        wider["change"] = dict(wider["change"], services={"fakeapi": {"routes": ["GET /ok", "GET /v2/**", "POST /ok"], "daily_max": None}})
        st, out, _ = self.door("POST", "/api/act", {"act": wider, "credential": self.auth.assertion(ch["challenge"])})
        self.assertEqual(st, 403)
        self.assertIn("changed after the challenge", out["error"])
        self.assertEqual(self.k.programs.all(), {})

    def test_the_request_edited_in_the_store_after_the_challenge_is_refused(self):
        rid = self.ask()
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "request_approve", "request": rid})
        reqs = self.k.programs.requests()
        reqs[rid]["services"] = {"fakeapi": {"routes": ["GET /v2/**"], "daily_max": None}}
        self.k.vault._save(self.k.programs.req_path, reqs)
        st, out, _ = self.door("POST", "/api/act", {"act": ch["act"], "credential": self.auth.assertion(ch["challenge"])})
        self.assertEqual(st, 409)
        self.assertEqual(self.k.programs.all(), {})

    def test_wrong_origin_and_replay_are_refused(self):
        rid = self.ask()
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "request_approve", "request": rid})
        st, out, _ = self.door("POST", "/api/act", {"act": ch["act"], "credential": self.auth.assertion(ch["challenge"], origin="https://keeper.test:8443")})
        self.assertEqual(st, 403)
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "request_approve", "request": rid})
        cred = self.auth.assertion(ch["challenge"])
        self.assertEqual(self.door("POST", "/api/act", {"act": ch["act"], "credential": cred})[0], 200)
        self.assertEqual(self.door("POST", "/api/act", {"act": ch["act"], "credential": cred})[0], 403, "replay")

    def test_suspend_and_remove_at_the_door(self):
        rid = self.ask()
        st, out, _ = self.act(self.auth, {"act": "request_approve", "request": rid})
        tok = open(out["token_file"]).read().strip()
        self.assertEqual(self.act(self.auth, {"act": "program_suspend", "name": "speech"})[0], 200)
        self.assertEqual(self.get("/fakeapi/ok", headers={"X-Keeper-Client": tok})[0], 403)
        self.assertEqual(self.act(self.auth, {"act": "program_remove", "name": "speech"})[0], 200)
        self.assertEqual(self.get("/fakeapi/ok", headers={"X-Keeper-Client": tok})[0], 401)

    def test_a_bind_from_the_agent_waits_at_the_door_and_shows_no_value(self):
        self.k.cfg["bind_uids"] = [0]
        keeper_client.confirm("eeeeffff", self.spool("eeeeffff", FAKE_KEY), {"detector": "d2-anthropic"}, sock=self.sock)
        out = keeper_client.call({"op": "attach", "handle": "eeeeffff", "service": "slowapi"}, self.sock)
        self.assertFalse(out["bound"])
        rid = out["pending"]
        self.assertNotIn("slowapi", self.k.vault.bindings())
        st, state, _ = self.door("GET", "/api/state")
        r = [x for x in state["program_requests"] if x["id"] == rid][0]
        self.assertIn("detector d2-anthropic, %d characters long" % len(FAKE_KEY), r["what"][0])
        self.assertNotIn(FAKE_KEY, json.dumps(state))
        st, res, _ = self.act(self.auth, {"act": "request_approve", "request": rid})
        self.assertEqual(st, 200, res)
        self.assertEqual(self.k.vault.bindings()["slowapi"], "eeeeffff")


class TestMigration(ProgBase):
    """Runbook step 44's order on scratch: at every step every consumer answers."""

    def test_no_consumer_is_locked_out_at_any_step(self):
        legacy = TOKEN
        self.assertEqual(self.call(legacy)[0], 200, "step 0: everyone on the shared token")
        gw = self.add("gateway", {"fakeapi": {"routes": ["GET /ok", "POST /ok"], "daily_max": None}})
        sp = self.add("speech", {"fakeapi": {"routes": ["POST /ok"], "daily_max": None}})
        for t, m in ((legacy, "GET"), (gw, "GET"), (sp, "POST")):
            self.assertEqual(self.call(t, method=m)[0], 200, "step 1: programs exist, the shared token still works")
        # step 2: the consumers switch (switch-consumer.py --program); step 3: root retires the shared token
        with open(self.tokens, "w") as f:
            f.write("# name token\n")
        self.k.stop()
        self.k = keeperd.Keeper(self.cfg).start()
        self.assertEqual(self.call(legacy)[0], 401, "step 3: the shared token is gone")
        self.assertEqual(self.call(gw)[0], 200)
        self.assertEqual(self.call(sp, method="POST")[0], 200)
        self.assertEqual(self.call(sp)[0], 403, "speech keeps only its own route")


if __name__ == "__main__":
    unittest.main()
