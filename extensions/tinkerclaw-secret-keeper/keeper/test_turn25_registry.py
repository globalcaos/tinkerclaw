"""Turn 25: the secret registry at the Door. A real keeperd with the real Door on scratch, and the real password helper
(install/keeper-pwcheck.py, run as this user on a scratch shadow file with a FAKE password). FAKE values only."""
import base64
import contextlib
import hashlib
import http.client
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import keeper_client  # noqa: E402
from test_door import ORIGIN, Authenticator, DoorBase  # noqa: E402
from test_keeperd import FAKE_KEY  # noqa: E402

PWCHECK = os.path.join(HERE, "..", "install", "keeper-pwcheck.py")
PASSWORD = "FAKE-owner-password-turn25"
WRONG = "FAKE-wrong-password-turn25"
ADOPTED = "FAKE-adopted-value-turn25-0001"
OWNED = "FAKE-owned-value-turn25-0002"
CARD = {"name": "Example key", "kind": "bound", "level": "high", "context": "example context", "use": "example use",
        "used_by": ["example gateway"], "where": "vault", "consequence": "example consequence", "replace": "make a new one"}


def _pwcheck_module():
    spec = importlib.util.spec_from_file_location("keeper_pwcheck_t25", PWCHECK)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class RegistryBase(DoorBase):
    def setUp(self):
        super().setUp()
        setting = "$6$FAKEsaltFAKEsalt$"
        shadow = os.path.join(self.tmp, "shadow")
        with open(shadow, "w") as f:
            f.write("exampleowner:%s:20000:0:99999:7:::\n" % _pwcheck_module().crypt_hash(PASSWORD.encode(), setting))
        sock = os.path.join(self.tmp, "pw.sock")
        self.helper_log = os.path.join(self.tmp, "pw.log")
        with open(self.helper_log, "w") as log:
            self.helper = subprocess.Popen(
                [sys.executable, "-I", PWCHECK, "--user", "exampleowner", "--shadow", shadow, "--socket", sock,
                 "--state", os.path.join(self.tmp, "pw-state.json"), "--allow-uid", str(os.getuid())], stderr=log)
        for _ in range(200):
            if os.path.exists(sock):
                break
            time.sleep(0.05)
        self.cfg["registry_pwcheck_socket"] = sock
        self.cookie = self.token = None

    def tearDown(self):
        self.helper.terminate()
        self.helper.wait(timeout=10)
        super().tearDown()

    # ---- a browser: cookie and token kept like the page keeps them
    def send(self, method, path, body=None, headers=None):
        c = http.client.HTTPConnection("127.0.0.1", self.k.door.port, timeout=60)
        data = json.dumps(body).encode() if body is not None else None
        h = dict(headers or {})
        if data is not None:
            h["Content-Type"] = "application/json"
        c.request(method, path, body=data, headers=h)
        r = c.getresponse()
        raw, hdrs = r.read(), dict(r.getheaders())
        c.close()
        try:
            return r.status, json.loads(raw), hdrs
        except ValueError:
            return r.status, raw, hdrs

    def reg(self, route, body=None, origin=ORIGIN, cookie=True, token=True):
        h = {}
        if origin:
            h["Origin"] = origin
        if cookie and self.cookie:
            h["Cookie"] = "other=1; " + self.cookie
        if token and self.token:
            h["X-Keeper-Registry"] = self.token
        return self.send("POST", "/api/registry/" + route, body or {}, h)

    def unlock(self, password=PASSWORD, **kw):
        st, out, hdrs = self.reg("unlock", {"password": password}, **kw)
        if st == 200:
            self.token = out["token"]
            self.cookie = hdrs["Set-Cookie"].split(";")[0]
        return st, out, hdrs

    def adopt(self, hid="eeeeffff", value=ADOPTED, detector="d2-example"):
        self.assertTrue(keeper_client.confirm(hid, self.spool(hid, value), {"detector": detector, "source": "test"}, sock=self.sock))
        return "vault:" + hid

    def own(self, name="test vm", value=OWNED):
        self.k.owned.add_value(name, "", value, "test")
        return "owned:" + name

    def card(self, cid, **fields):
        base = dict(CARD, kind=cid.split(":", 1)[0])
        base.update(fields)
        self.k.registry.edit(cid, base, "test")

    def tapped(self, auth, route, body, **kw):
        st, ask, _ = self.reg(route, body)
        self.assertEqual(st, 200, ask)
        self.assertTrue(ask.get("need_tap"), ask)
        self.assertNotIn("value", ask)
        return self.reg(route, dict(body, credential=auth.assertion(ask["challenge"], **kw)))

    def state_files(self):
        out = []
        for root, _, files in os.walk(self.cfg["state_dir"]):
            for f in files:
                if not f.endswith(".age"):
                    out.append(open(os.path.join(root, f), errors="replace").read())
        return "\n".join(out)


class TestPage(RegistryBase):
    def test_the_page_is_the_keepers_own_with_a_pinned_script(self):
        self.card("bound:crown", level="critical")
        st, page, hdrs = self.send("GET", "/registry")
        self.assertEqual(st, 200)
        page = page.decode()
        script = page.split("<script>")[1].split("</script>")[0]
        style = page.split("<style>")[1].split("</style>")[0]
        csp = hdrs["Content-Security-Policy"]
        for text, directive in ((script, "script-src"), (style, "style-src")):
            h = base64.b64encode(hashlib.sha256(text.encode()).digest()).decode()
            self.assertIn("%s 'sha256-%s'" % (directive, h), csp)
        self.assertIn("frame-ancestors 'none'", csp)
        self.assertEqual(hdrs["X-Frame-Options"], "DENY")
        self.assertIn(ORIGIN + "/registry", page)
        self.assertNotIn("innerHTML", script)
        self.assertNotIn("example consequence", page)
        self.assertNotIn("example consequence", json.dumps(self.send("GET", "/api/state")[1]), "no card in the public state")

    def test_the_door_page_keeps_its_own_policy_and_links_here(self):
        st, page, hdrs = self.send("GET", "/")
        script = page.decode().split("<script>")[1].split("</script>")[0]
        self.assertIn(base64.b64encode(hashlib.sha256(script.encode()).digest()).decode(), hdrs["Content-Security-Policy"])
        self.assertIn("href='/registry'", page.decode())


class TestUnlock(RegistryBase):
    def test_a_right_password_opens_a_session_with_a_locked_down_cookie(self):
        st, out, hdrs = self.unlock()
        self.assertEqual((st, out["seconds"]), (200, 300), out)
        c = hdrs["Set-Cookie"]
        for part in ("__Host-keeper_registry=", "Max-Age=300", "Path=/", "Secure", "HttpOnly", "SameSite=Strict"):
            self.assertIn(part, c)
        self.assertNotIn("Domain", c)
        self.assertNotIn(out["token"], c, "the second token never travels in the cookie")
        self.assertEqual(self.reg("list")[0], 200)

    def test_wrong_passwords_lock_and_leave_a_notice(self):
        for _ in range(4):
            self.assertEqual(self.unlock(WRONG)[0], 403)
        st, out, hdrs = self.unlock(WRONG)
        self.assertEqual(st, 429, out)
        self.assertNotIn("Set-Cookie", hdrs)
        self.assertGreater(out["locked"], 800)
        self.assertEqual(self.unlock(PASSWORD)[0], 429, "even the right one waits")
        self.assertEqual(self.unlock(PASSWORD)[0], 429)
        ledger = self.ledger_text()
        self.assertEqual(ledger.count("registry-unlock\tlocked"), 1, "one line per lock, not per try")
        self.assertEqual(ledger.count("registry-unlock\twrong password"), 4)
        state = self.send("GET", "/api/state")[1]
        self.assertEqual(state["registry"]["locks_today"], 1)
        self.assertIsNotNone(state["registry"]["locked_until"])
        for secret in (PASSWORD, WRONG):
            self.assertNotIn(secret, self.state_files())
            self.assertNotIn(secret, open(self.helper_log).read())

    def test_every_route_wants_the_doors_own_origin(self):
        for origin in (None, "https://example.com", ORIGIN + ".example.com", ORIGIN.rsplit(":", 1)[0] + ":8443"):
            self.assertEqual(self.unlock(origin=origin)[0], 403, origin)
        self.assertNotIn("yes", open(self.helper_log).read(), "the helper was not asked")
        self.unlock()
        for route in ("list", "show", "group", "edit", "accept", "reject", "lock"):
            self.assertEqual(self.reg(route, origin="https://example.com")[0], 403, route)

    def test_no_password_or_an_overlong_one_is_not_a_try(self):
        for bad in ("", "x" * 1025, 7, None):
            self.assertEqual(self.reg("unlock", {"password": bad})[0], 400)
        self.assertEqual(open(self.helper_log).read().count("no ("), 0)

    def test_without_the_helper_the_page_stays_shut(self):
        self.helper.terminate()
        self.helper.wait(timeout=10)
        st, out, _ = self.unlock()
        self.assertEqual(st, 503, out)
        self.assertNotIn(PASSWORD, self.state_files())


class TestSession(RegistryBase):
    def test_nothing_without_both_halves(self):
        for route in ("list", "group", "show", "edit", "accept", "reject", "lock"):
            self.assertEqual(self.reg(route)[0], 401, route)
        self.unlock()
        self.assertEqual(self.reg("list", cookie=False)[0], 401)
        self.assertEqual(self.reg("list", token=False)[0], 401, "a cookie alone is what another port would receive")
        good = self.token
        self.token = "FAKE-guessed-token"
        self.assertEqual(self.reg("list")[0], 401)
        self.assertEqual(self.reg("lock")[0], 401)
        self.token = good
        self.assertEqual(self.reg("list")[0], 200, "a bad request does not end the owner's session")

    def test_five_minutes_and_not_extended(self):
        self.unlock()
        self.t[0] += 299
        st, out, _ = self.reg("list")
        self.assertEqual((st, out["expires_in"]), (200, 1))
        self.t[0] += 2
        self.assertEqual(self.reg("list")[0], 401)

    def test_one_session_at_a_time_and_a_lock_button(self):
        self.unlock()
        first = (self.cookie, self.token)
        self.unlock()
        second = (self.cookie, self.token)
        self.cookie, self.token = first
        self.assertEqual(self.reg("list")[0], 401)
        self.cookie, self.token = second
        st, _, hdrs = self.reg("lock")
        self.assertEqual(st, 200)
        self.assertIn("Max-Age=0", hdrs["Set-Cookie"])
        self.assertEqual(self.reg("list")[0], 401)


class TestList(RegistryBase):
    def test_named_first_the_rest_grouped_by_rule_and_no_value(self):
        a1 = self.adopt()
        self.adopt("gggghhhh", "FAKE-adopted-value-turn25-0003")
        self.own()
        self.card("bound:crown", level="critical")
        self.card("file:~/.config/example/x.secret", level="low", open_by_choice=True)
        self.unlock()
        st, out, _ = self.reg("list")
        self.assertEqual(st, 200, out)
        by_id = {v["id"]: v for v in out["named"]}
        self.assertEqual(set(by_id), {"bound:crown", "bound:fakeapi", "owned:test vm", "file:~/.config/example/x.secret"})
        self.assertEqual(out["named"][0]["id"], "bound:crown", "the worst first")
        self.assertEqual(by_id["bound:fakeapi"]["flags"], ["no card yet"])
        self.assertTrue(by_id["bound:crown"]["held"])
        self.assertFalse(by_id["file:~/.config/example/x.secret"]["held"])
        self.assertEqual(out["adopted"], {"total": 2, "rules": [{"rule": "d2-example", "count": 2}]})
        text = json.dumps(out)
        for value in (ADOPTED, OWNED, FAKE_KEY):
            self.assertNotIn(value, text)
        st, out, _ = self.reg("list", {"level": "critical"})
        self.assertEqual([v["id"] for v in out["named"]], ["bound:crown"])
        self.assertEqual(out["adopted"]["total"], 0)
        self.assertEqual(self.reg("list", {"level": "enormous"})[0], 400)
        st, out, _ = self.reg("group", {"rule": "d2-example", "offset": 0})
        self.assertEqual((st, out["count"]), (200, 2), out)
        self.assertIn(a1, [e["id"] for e in out["entries"]])
        self.assertNotIn(ADOPTED, json.dumps(out))


class TestShow(RegistryBase):
    def test_a_vault_an_owned_and_an_adopted_value_each_with_a_ledger_line(self):
        a1 = self.adopt()
        o = self.own()
        self.unlock()
        for cid, value in (("bound:fakeapi", FAKE_KEY), (a1, ADOPTED), (o, OWNED)):
            self.k.vault.cache.clear()
            st, out, _ = self.reg("show", {"id": cid})
            self.assertEqual((st, out.get("value"), out.get("seconds")), (200, value, 60), cid)
            self.assertIn("registry-show\t%s\tpassword" % cid, self.ledger_text())
            self.assertEqual(self.k.vault.cache, {}, "a value looked at is not kept in memory")
        for value in (ADOPTED, OWNED, FAKE_KEY, PASSWORD):
            self.assertNotIn(value, self.state_files())

    def test_what_the_keeper_does_not_hold_is_not_shown(self):
        self.card("file:~/.config/example/x.secret", level="low")
        self.unlock()
        hid = json.load(open(os.path.join(self.cfg["state_dir"], "bindings.json")))["crown"]
        for cid in ("file:~/.config/example/x.secret", "sealed:x.age", "bound:nothing", "ssh:nothing", "owned:nothing",
                    "vault:zzzzzzzz", "vault:../index.json", "vault:" + hid):
            st, out, _ = self.reg("show", {"id": cid})
            self.assertEqual(st, 404, (cid, out))
            self.assertNotIn("value", out)


class TestTap(RegistryBase):
    def test_a_critical_entry_and_an_unclassified_copy_want_the_passkey_too(self):
        a1 = self.adopt()
        self.card("bound:crown", level="critical")
        self.unlock()
        self.assertIn("value", self.reg("show", {"id": "bound:crown"})[1], "with no passkey the password is the gate")
        auth = Authenticator()
        self.enrol(auth)
        for cid in ("bound:crown", a1):
            st, out, _ = self.tapped(auth, "show", {"id": cid})
            self.assertEqual(st, 200, out)
            self.assertIn("value", out)
        self.assertRegex(self.ledger_text(), r"registry-show\tbound:crown\tpasskey:")
        self.assertNotIn("need_tap", self.reg("show", {"id": "bound:fakeapi"})[1], "a named entry below critical: no tap")

    def test_the_tap_signs_one_entry_once_on_this_origin(self):
        self.card("bound:crown", level="critical")
        self.card("bound:fakeapi", level="critical")
        auth = Authenticator()
        self.enrol(auth)
        self.unlock()
        ask = self.reg("show", {"id": "bound:crown"})[1]
        cred = auth.assertion(ask["challenge"])
        self.assertEqual(self.reg("show", {"id": "bound:fakeapi", "credential": cred})[0], 403)
        self.assertEqual(self.reg("show", {"id": "bound:crown", "credential": cred})[0], 403, "single use")
        ask = self.reg("show", {"id": "bound:crown"})[1]
        bad = auth.assertion(ask["challenge"], origin="https://example.com")
        st, out, _ = self.reg("show", {"id": "bound:crown", "credential": bad})
        self.assertEqual(st, 403, out)
        self.assertNotIn("value", out)
        ask = self.reg("show", {"id": "bound:crown"})[1]
        st, out, _ = self.send("POST", "/api/act", {"act": ask["act"], "credential": auth.assertion(ask["challenge"])})
        self.assertEqual(st, 403, "a registry challenge is no Door act")

    def test_removing_the_need_for_a_tap_needs_one(self):
        a1 = self.adopt()
        self.card("bound:crown", level="critical")
        auth = Authenticator()
        self.enrol(auth)
        self.unlock()
        for cid, fields in (("bound:crown", {"level": "low"}), (a1, {"name": "x", "kind": "vault", "level": "low"})):
            st, out, _ = self.tapped(auth, "edit", {"id": cid, "fields": fields})
            self.assertEqual((st, out["card"]["level"]), (200, "low"), out)
        st, out, _ = self.reg("edit", {"id": "bound:crown", "fields": {"level": "critical"}})
        self.assertEqual(out["card"]["level"], "critical", "raising needs no tap")
        pid = keeper_client.call({"op": "card_propose", "client": "tester", "id": "bound:crown", "fields": {"level": "medium"},
                                  "reason": "x"}, sock=self.sock)["proposal"]
        st, out, _ = self.tapped(auth, "accept", {"proposal": pid})
        self.assertEqual((st, out["card"]["level"]), (200, "medium"), out)


class TestCards(RegistryBase):
    def propose(self, fields=None, cid="bound:fakeapi", client="tester", reason="found its user"):
        return keeper_client.call({"op": "card_propose", "client": client, "id": cid, "fields": fields or CARD,
                                   "reason": reason}, sock=self.sock)

    def test_the_agent_proposes_and_the_owner_decides(self):
        out = self.propose()
        self.assertEqual(set(out), {"ok", "proposal"}, "no card comes back")
        self.assertIsNone(self.k.registry.get("bound:fakeapi"))
        self.unlock()
        listed = self.reg("list")[1]["proposals"]
        self.assertEqual([(p["pid"], p["reason"]) for p in listed], [(out["proposal"], "found its user")])
        st, got, _ = self.reg("accept", {"proposal": out["proposal"]})
        self.assertEqual((st, got["card"]["name"]), (200, "Example key"), got)
        self.assertEqual(self.reg("accept", {"proposal": out["proposal"]})[0], 404)
        second = self.propose({"context": "something else"})["proposal"]
        self.assertEqual(self.reg("reject", {"proposal": second})[0], 200)
        self.assertEqual(self.k.registry.get("bound:fakeapi")["context"], "example context")

    def test_the_owner_edits_and_a_secret_in_a_field_is_refused(self):
        self.unlock()
        st, out, _ = self.reg("edit", {"id": "bound:fakeapi", "fields": CARD})
        self.assertEqual(st, 200, out)
        st, out, _ = self.reg("edit", {"id": "bound:fakeapi", "fields": {"context": FAKE_KEY}})
        self.assertEqual(st, 400, out)
        self.assertNotIn(FAKE_KEY, json.dumps(out))
        self.assertNotIn(FAKE_KEY, self.state_files())
        with self.assertRaises(keeper_client.KeeperError) as cm:
            self.propose({"context": FAKE_KEY})
        self.assertNotIn(FAKE_KEY, str(cm.exception))

    def test_an_unknown_client_and_a_zone_j_import_are_refused(self):
        with self.assertRaises(keeper_client.KeeperError):
            self.propose(client="nobody")
        with self.assertRaises(keeper_client.KeeperError) as cm:
            keeper_client.call({"op": "registry_import", "cards": [dict(CARD, id="bound:fakeapi")]}, sock=self.sock)
        self.assertIn("root", str(cm.exception))
        self.assertEqual(self.k.registry.cards(), {})

    def test_the_root_tool_imports_the_example_file_and_keeps_the_owners_edits(self):
        spec = importlib.util.spec_from_file_location("keeper_registry_tool", os.path.join(HERE, "keeper-registry.py"))
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        seed = os.path.join(HERE, "..", "install", "registry-seed.json")
        call = lambda req: self.k.rpc(req, uid=0)  # noqa: E731
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(tool.main(["import", seed], call=call), 0)
            self.k.registry.edit("ssh:id_example", {"context": "the owner's own words"}, "owner")
            self.assertEqual(tool.main(["import", seed], call=call), 0)
        self.assertIn("4 added, 0 replaced, 0 already there", buf.getvalue())
        self.assertIn("0 added, 0 replaced, 4 already there", buf.getvalue())
        self.assertEqual(self.k.registry.get("ssh:id_example")["context"], "the owner's own words")

    def test_the_example_file_holds_nothing_secret_shaped(self):
        with open(os.path.join(HERE, "..", "install", "registry-seed.json")) as f:
            self.assertEqual(self.k.detect.detect(f.read(), self.k.det), [])


class TestInstaller(unittest.TestCase):
    def test_a_dry_run_installs_the_registry_and_the_helper_for_the_named_owner(self):
        import shutil
        import tempfile
        import pwd
        root = tempfile.mkdtemp(prefix="t25-install-")
        self.addCleanup(shutil.rmtree, root, True)
        me = pwd.getpwuid(os.getuid()).pw_name
        age = os.path.dirname(shutil.which("age") or os.path.expanduser("~/.local/bin/age"))
        r = subprocess.run(["bash", os.path.join(HERE, "..", "install", "keeper-daemon-install.sh"), "--root", root,
                            "--owner", me, "--age-dir", age], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        for f in ("registry.py", "registry_door.py", "keeper-registry.py", "keeper-pwcheck.py"):
            self.assertTrue(os.path.isfile(os.path.join(root, "opt", "keeper", f)), f)
        units = os.path.join(root, "etc", "systemd", "system")
        service = open(os.path.join(units, "keeper-pwcheck.service")).read()
        self.assertIn("--user %s " % me, service)
        self.assertNotIn("@OWNER@", re.sub(r"(?m)^#.*$", "", service))
        self.assertIn("ListenStream=/run/keeper-pwcheck.sock", open(os.path.join(units, "keeper-pwcheck.socket")).read())
        # 2026-12-03: both import tools died on the live keeper (keeper_client.py was not installed beside them)
        for tool in ("keeper-registry.py", "keeper-owned.py"):
            r = subprocess.run([sys.executable, "-I", os.path.join(root, "opt", "keeper", tool), "--help"],
                               capture_output=True, text=True, cwd="/")
            self.assertEqual(r.returncode, 0, "%s: %s" % (tool, r.stderr))


if __name__ == "__main__":
    unittest.main()
