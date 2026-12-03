"""Turn 12: a Tier B ssh key through a Door grant, on scratch (two sshd, a software passkey). The key is loaded with
ssh-add -t and -h for the granted hosts only, removed on revoke, and loaded again after a restart with the time left."""
import http.client
import json
import os
import subprocess
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import keeper_client  # noqa: E402
import keeperd  # noqa: E402
from test_door import Authenticator  # noqa: E402
from test_ssh_agent import TestSshVerb  # noqa: E402

RP, ORIGIN = "keeper.test", "https://keeper.test:8447"
CROWN_WHY = "FAKE-scratch crown key: root on the lab machines"


class TestDoorSsh(TestSshVerb):
    def setUp(self):
        super().setUp()
        cat = json.load(open(self.cat))
        cat["ssh_keys"]["crown"] = {"hosts": ["lab1", "lab2"], "tier": "B", "_why": CROWN_WHY}
        with open(self.cat, "w") as f:
            json.dump(cat, f)
        with open(self.user_cfg, "a") as f:
            for alias, port in (("crown1", self.ports["lab1"]), ("crown2", self.ports["lab2"])):
                f.write("Host %s\n  HostName 127.0.0.1\n  Port %d\n  User %s\n  IdentityAgent %s\n  IdentityFile %s.pub\n"
                        "  IdentitiesOnly yes\n  UserKnownHostsFile %s\n  StrictHostKeyChecking yes\n  BatchMode yes\n"
                        % (alias, port, os.environ.get("USER", "globalcaos"), self.sock, self.crown, self.user_kh))
        self.t = [time.time()]
        self.auth = Authenticator()

    def start(self, uids=None, once_seconds=600):
        k = super().start(uids)
        k.stop()
        self.cfg.update(door_enabled=True, door_port=0, door_rp_id=RP, door_origin=ORIGIN, door_ssh_once_seconds=once_seconds)
        self.k = keeperd.Keeper(self.cfg).start()
        self.k.door.clock = lambda: self.t[0]
        return self.k

    def door(self, method, path, body=None):
        c = http.client.HTTPConnection("127.0.0.1", self.k.door.port, timeout=30)
        data = json.dumps(body).encode() if body is not None else None
        c.request(method, path, body=data, headers={"Content-Type": "application/json"} if data else {})
        r = c.getresponse()
        out = json.loads(r.read())
        c.close()
        return r.status, out

    def enrol(self):
        token = self.k.door.enrol_token(self.t[0], "root")
        st, opts = self.door("POST", "/api/enrol/options", {"token": token})
        self.assertEqual(self.door("POST", "/api/enrol/finish", {"token": token, "credential": self.auth.register(opts["challenge"])})[0], 200)

    def act(self, body):
        st, ch = self.door("POST", "/api/challenge", body)
        if st != 200:
            return st, ch
        return self.door("POST", "/api/act", {"act": ch["act"], "credential": self.auth.assertion(ch["challenge"])})

    def ask(self, hosts=None):
        req = {"op": "request_grant", "client": "tester", "service": "ssh:crown", "reason": "deploy the lab fix"}
        if hosts:
            req["hosts"] = hosts
        return keeper_client.call(req, sock=os.path.join(self.tmp, "k.sock"))["request"]

    def listed(self):
        out = subprocess.run(["ssh-add", "-L"], env=self.agent_env(), capture_output=True, text=True).stdout
        return open(self.crown + ".pub").read().split()[1] in out

    def test_a_grant_loads_the_key_for_the_granted_host_only(self):
        self.start()
        self.enrol()
        self.assertNotEqual(self.ssh("crown1").stdout.strip(), "LOGIN_OK", "Tier B is not loaded before a grant")
        rid = self.ask(["lab1"])
        st, out = self.act({"act": "approve", "request": rid, "choice": "hours", "hours": 1})
        self.assertEqual(st, 200, out)
        self.assertTrue(self.listed())
        self.assertEqual(self.ssh("crown1").stdout.strip(), "LOGIN_OK")
        self.assertNotEqual(self.ssh("crown2").stdout.strip(), "LOGIN_OK", "a host outside the grant is refused")
        led = self.ledger()
        self.assertRegex(led, r"ssh\tcrown\tlab1\tgrant-load\tok\t3(59[0-9]|600)s")
        self.assertRegex(led, r"ssh\tcrown\tlab1\tsign\tok")

    def test_the_key_is_gone_when_the_grant_ends(self):
        self.start(once_seconds=3)
        self.enrol()
        self.assertEqual(self.act({"act": "approve", "request": self.ask(), "choice": "once"})[0], 200)
        self.assertTrue(self.listed())
        time.sleep(4.5)
        self.assertFalse(self.listed(), "ssh-add -t made the agent forget it")
        self.assertNotEqual(self.ssh("crown1").stdout.strip(), "LOGIN_OK")

    def test_revoke_removes_it_at_once(self):
        self.start()
        self.enrol()
        st, out = self.act({"act": "approve", "request": self.ask(), "choice": "hours", "hours": 1})
        self.assertTrue(self.listed())
        self.assertEqual(self.act({"act": "revoke", "grant": out["grant"]})[0], 200)
        self.assertFalse(self.listed())
        self.assertNotEqual(self.ssh("crown1").stdout.strip(), "LOGIN_OK")
        self.assertRegex(self.ledger(), r"ssh\tcrown\t-\tunload\tok\trevoked")

    def set_grant_ends(self, ends):
        p = os.path.join(self.state, "grants.json")
        grants = json.load(open(p))
        for g in grants.values():
            g["ends"] = ends
        with open(p, "w") as f:
            json.dump(grants, f)

    def test_a_restart_loads_active_grants_with_the_time_left_and_not_ended_ones(self):
        # reload_ssh runs inside start(), on the real clock: the grant's end is set on that clock
        self.start()
        self.enrol()
        self.assertEqual(self.act({"act": "approve", "request": self.ask(["lab1"]), "choice": "hours", "hours": 1})[0], 200)
        self.k.stop()
        self.k = None
        self.set_grant_ends(time.time() + 1200)
        self.start()
        self.assertTrue(self.listed(), "loaded again after the restart")
        self.assertRegex(self.ledger(), r"ssh\tcrown\tlab1\tgrant-load\tok\t1(1[0-9]{2}|200)s", "with the time left")
        self.assertEqual(self.ssh("crown1").stdout.strip(), "LOGIN_OK")
        self.k.stop()
        self.k = None
        self.set_grant_ends(time.time() - 1)
        self.start()
        self.assertFalse(self.listed(), "an ended grant is not loaded again")

    def test_until_revoked_is_refused_and_the_page_says_what_the_key_opens(self):
        self.start()
        self.enrol()
        rid = self.ask()
        st, out = self.door("POST", "/api/challenge", {"act": "approve", "request": rid, "choice": "forever"})
        self.assertEqual(st, 400)
        self.assertIn("for a time", out["error"])
        st, state = self.door("GET", "/api/state")
        f = state["pending"][0]["facts"]
        self.assertEqual(f["tier"], "B")
        self.assertIn("This key opens: lab1, lab2", f["what"])
        self.assertIn(CROWN_WHY, f["what"])
        self.assertEqual(state["pending"][0]["action"], "hosts lab1,lab2")
        self.assertFalse(self.listed())


def load_tests(loader, tests, pattern):
    # only the tests this file defines (the inherited ssh tests run in test_ssh_agent.py)
    return unittest.TestSuite(TestDoorSsh(n) for n in sorted(TestDoorSsh.__dict__) if n.startswith("test_"))


if __name__ == "__main__":
    unittest.main()
