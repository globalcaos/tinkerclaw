"""Turn 24: the owner sees a value he stored, at the Door and nowhere else. A real keeperd with the real Door on
scratch, a software passkey (test_door.Authenticator), FAKE values only."""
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
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import keeper_client  # noqa: E402
import keeperd  # noqa: E402
from test_door import ORIGIN, Authenticator, DoorBase  # noqa: E402
from test_keeperd import AGE, TOKEN  # noqa: E402

VALUE = "FAKE-vm-login\nuser: FAKEuser\npassword: FAKEpassw0rd-turn24"
OTHER = "FAKE-recovery-0123-4567-89ab"


class OwnedBase(DoorBase):
    def keep(self, auth, name, value, note="", value_for_hash=None):
        h = hashlib.sha256((value_for_hash if value_for_hash is not None else value).encode()).hexdigest()
        st, ch, _ = self.door("POST", "/api/challenge", {"act": "owned_add", "name": name, "note": note, "value_sha256": h})
        if st != 200:
            return st, ch, {}
        return self.door("POST", "/api/act", {"act": ch["act"], "credential": auth.assertion(ch["challenge"]), "value": value})

    def show(self, auth, name, request=None, **kw):
        body = {"act": "reveal", "name": name}
        if request is not None:
            body["request"] = request
        return self.act(auth, body, **kw)

    def sealed(self, value, recipients=None):
        r = subprocess.run([AGE, "-R", recipients or self.rcpt], input=value.encode(), capture_output=True, check=True)
        return base64.b64encode(r.stdout).decode()

    def everything_readable_without_a_tap(self):
        """What zone J can read: the Door's state, the keeper's status, every file in the state folder but the vault
        and owned ciphertexts (they are age files)."""
        out = [json.dumps(self.door("GET", "/api/state")[1]), json.dumps(keeper_client.status(sock=self.sock))]
        for root, _, files in os.walk(self.cfg["state_dir"]):
            for f in files:
                if not f.endswith(".age"):
                    out.append(open(os.path.join(root, f), errors="replace").read())
        return "\n".join(out)


class TestKeepAndShow(OwnedBase):
    def test_kept_at_the_door_then_shown_to_the_tap_only(self):
        a = Authenticator()
        self.enrol(a)
        st, out, _ = self.keep(a, "test vm", VALUE, note="test VM login")
        self.assertEqual(st, 200, out)
        self.assertEqual(out["length"], len(VALUE.encode()))
        self.assertNotIn("FAKEpassw0rd", self.everything_readable_without_a_tap())
        self.assertNotIn("test vm", json.dumps(self.k.vault.index()), "not a vault entry: no verb can bind it")
        st, out, hdrs = self.show(a, "test vm")
        self.assertEqual(st, 200, out)
        self.assertEqual(out["value"], VALUE)
        self.assertEqual(out["seconds"], 60)
        self.assertEqual(hdrs.get("Cache-Control"), "no-store")
        self.assertNotIn("FAKEpassw0rd", self.everything_readable_without_a_tap(), "shown once, written nowhere")
        e = [x for x in self.door("GET", "/api/state")[1]["owned"]["entries"] if x["name"] == "test vm"][0]
        self.assertEqual(e["shown_today"], 1)
        rows = [r for r in self.ledger_text().splitlines() if "\treveal\t" in r]
        self.assertEqual(len(rows), 1)
        self.assertIn("passkey:", rows[0])

    def test_a_value_other_than_the_signed_one_is_refused_and_nothing_is_kept(self):
        a = Authenticator()
        self.enrol(a)
        st, out, _ = self.keep(a, "x", VALUE, value_for_hash=OTHER)
        self.assertEqual(st, 400, out)
        self.assertEqual(self.k.owned.index(), {})

    def test_a_taken_name_is_refused(self):
        a = Authenticator()
        self.enrol(a)
        self.assertEqual(self.keep(a, "x", VALUE)[0], 200)
        self.assertEqual(self.keep(a, "x", OTHER)[0], 409)

    def test_no_passkey_no_keep_and_no_show_and_the_page_says_so(self):
        self.k.owned.import_sealed("imported", "", base64.b64decode(self.sealed(VALUE)), "root")
        st, out, _ = self.door("POST", "/api/challenge", {"act": "reveal", "name": "imported"})
        self.assertEqual((st, out.get("error")), (409, "no passkey enrolled"))
        st, page, _ = self.door("GET", "/")
        self.assertIn(b"No passkey is enrolled", page)
        self.assertIn(b"/var/lib/keeper/owned/FILE.age", page)

    def test_a_tap_from_another_origin_shows_nothing(self):
        a = Authenticator()
        self.enrol(a)
        self.keep(a, "x", VALUE)
        st, out, _ = self.show(a, "x", origin="https://jarvis.example.ts.net:8443")
        self.assertEqual(st, 403)
        self.assertNotIn("FAKEpassw0rd", json.dumps(out))
        self.assertNotRegex(self.ledger_text(), r"Z\treveal\t", "no reveal row; the refused tap is logged as act ... refused")
        self.assertRegex(self.ledger_text(), r"\tact\treveal\t.*\trefused\t")


class TestTheAgentAsks(OwnedBase):
    def test_a_request_is_a_card_with_the_agents_words_and_comes_back_as_one_word(self):
        a = Authenticator()
        self.enrol(a)
        self.keep(a, "test vm", VALUE)
        out = keeper_client.call({"op": "request_reveal", "name": "test vm", "reason": "the architect asked for the test login\x07", "client": "tester"}, sock=self.sock)
        rid = out["request"]
        self.assertEqual(set(out), {"ok", "request", "door"})
        card = self.door("GET", "/api/state")[1]["owned"]["requests"][0]
        self.assertEqual((card["id"], card["name"]), (rid, "test vm"))
        self.assertNotIn("\x07", card["reason"])
        self.assertEqual(keeper_client.call({"op": "reveal_status", "request": rid}, sock=self.sock), {"ok": True, "status": "open"})
        st, shown, _ = self.show(a, "test vm", request=rid)
        self.assertEqual(shown["value"], VALUE, "the value goes to the owner's tap")
        st_out = keeper_client.call({"op": "reveal_status", "request": rid}, sock=self.sock)
        self.assertEqual(st_out, {"ok": True, "status": "shown"})

    def test_refused(self):
        a = Authenticator()
        self.enrol(a)
        self.keep(a, "x", VALUE)
        rid = keeper_client.call({"op": "request_reveal", "name": "x", "client": "tester"}, sock=self.sock)["request"]
        st, out, _ = self.act(a, {"act": "reveal_refuse", "request": rid})
        self.assertEqual(st, 200, out)
        self.assertEqual(keeper_client.call({"op": "reveal_status", "request": rid}, sock=self.sock)["status"], "refused")
        self.assertNotRegex(self.ledger_text(), r"Z\treveal\t")

    def test_an_unknown_name_and_an_unknown_client_are_refused(self):
        with self.assertRaises(keeper_client.KeeperError):
            keeper_client.call({"op": "request_reveal", "name": "nope", "client": "tester"}, sock=self.sock)
        self.k.owned.import_sealed("x", "", base64.b64decode(self.sealed(VALUE)), "root")
        with self.assertRaises(keeper_client.KeeperError):
            keeper_client.call({"op": "request_reveal", "name": "x", "client": "made-up"}, sock=self.sock)


class TestRootImport(OwnedBase):
    def test_root_imports_a_sealed_file_as_it_is(self):
        out = self.k.rpc({"op": "owned_import", "name": "laptop disk", "note": "LUKS", "ciphertext": self.sealed(OTHER)}, uid=0)
        self.assertEqual((out["name"], out["length"]), ("laptop disk", len(OTHER)))
        self.assertNotIn(OTHER, json.dumps(out))
        a = Authenticator()
        self.enrol(a)
        self.assertEqual(self.show(a, "laptop disk")[1]["value"], OTHER)

    def test_zone_j_cannot_import(self):
        with self.assertRaises(keeper_client.KeeperError) as cm:
            keeper_client.call({"op": "owned_import", "name": "x", "ciphertext": self.sealed(OTHER)}, sock=self.sock)
        self.assertIn("root", str(cm.exception))
        self.assertEqual(self.k.owned.index(), {})

    def test_a_file_the_keeper_cannot_open_is_refused(self):
        third = self.third_key + ".pub"
        with open(third, "w") as f:
            f.write(subprocess.run([AGE + "-keygen", "-y", self.third_key], capture_output=True, text=True, check=True).stdout)
        with self.assertRaises(keeperd.Refused) as cm:
            self.k.rpc({"op": "owned_import", "name": "x", "ciphertext": self.sealed(OTHER, recipients=third)}, uid=0)
        self.assertEqual(cm.exception.status, 422)

    def test_the_root_tool_imports_and_lists_and_prints_no_value(self):
        import contextlib
        import importlib.util
        import io
        spec = importlib.util.spec_from_file_location("keeper_owned", os.path.join(HERE, "keeper-owned.py"))
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        f = os.path.join(self.tmp, "sealed.age")
        with open(f, "wb") as fh:
            fh.write(base64.b64decode(self.sealed(OTHER)))
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = tool.main(["import", "laptop disk", f, "--note", "LUKS"], call=lambda req: self.k.rpc(req, uid=0))
            rc2 = tool.main(["list"], call=lambda req: keeper_client.call(req, sock=self.sock))
        self.assertEqual((rc, rc2), (0, 0))
        self.assertIn("'laptop disk': %d bytes" % len(OTHER), buf.getvalue())
        self.assertIn("laptop disk", buf.getvalue())
        self.assertNotIn(OTHER, buf.getvalue())
        self.assertTrue(os.path.exists(f), "the original is left where it is")
        st = keeper_client.status(sock=self.sock)
        self.assertEqual(st["owned"], {"entries": [{"name": "laptop disk", "shown_today": 0}]})
        self.assertNotIn("LUKS", json.dumps(st), "the note stays at the Door")


class TestRootList(OwnedBase):
    """The real socket with root's uid rules: SO_PEERCRED cannot be faked here, so the server's rpc is wrapped and
    every request that comes over the socket is judged as uid 0."""

    # what uid 0 could call before `list` was made to work: each has its own uid rule ahead of allowed_uids
    ROOT_OPS_BEFORE = {"program_admin", "owned_import", "registry_import",
                       "scrubber_heartbeat", "scrubber_ack", "plumber_heartbeat"}

    def as_root(self):
        real = self.k.rpc
        return mock.patch.object(self.k, "rpc", lambda req, uid, pid=None: real(req, 0, pid))

    def entry(self):
        self.k.owned.import_sealed("laptop disk", "FAKE-note-turn24", base64.b64decode(self.sealed(VALUE)), "root")

    def test_the_documented_list_command_works_as_root_and_prints_names_only(self):
        self.entry()
        spec = importlib.util.spec_from_file_location("keeper_owned", os.path.join(HERE, "keeper-owned.py"))
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        buf = io.StringIO()
        with self.as_root(), mock.patch.object(keeper_client, "SOCKET", self.sock), \
                contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            rc = tool.main(["list"])
        self.assertEqual(rc, 0)
        self.assertIn("laptop disk", buf.getvalue())
        self.assertIn("1 owned entry", buf.getvalue())
        for hidden in ("FAKEpassw0rd", "FAKE-vm-login", "FAKE-note-turn24"):
            self.assertNotIn(hidden, buf.getvalue())

    def test_root_is_given_the_list_and_no_other_new_op(self):
        self.entry()
        ops = TestNoValueFromZoneJ.ops(self)
        self.assertTrue({"status", "confirm", "attach", "request_reveal", "owned_list"} | self.ROOT_OPS_BEFORE <= ops, ops)
        with self.as_root():
            out = keeper_client.call({"op": "owned_list"}, sock=self.sock)
            self.assertEqual(out, {"ok": True, "owned": {"entries": [{"name": "laptop disk", "shown_today": 0}]}})
            for op in sorted(ops - self.ROOT_OPS_BEFORE - {"owned_list"}):
                with self.subTest(op=op):
                    with self.assertRaises(keeper_client.KeeperError) as cm:
                        keeper_client.call({"op": op}, sock=self.sock)
                    self.assertEqual(str(cm.exception), "403 caller uid not allowed")

    def test_another_uid_gets_no_list(self):
        self.entry()
        with self.assertRaises(keeperd.Refused) as cm:
            self.k.rpc({"op": "owned_list"}, uid=os.getuid() + 1)
        self.assertEqual(cm.exception.status, 403)


class TestNoValueFromZoneJ(OwnedBase):
    """Every socket op the keeper knows, old and new, called with every field a request could carry, and every Door
    route without a tap: none answers with the value. The op list is read from keeperd.py, so a new op is covered."""

    def ops(self):
        src = open(os.path.join(HERE, "keeperd.py")).read() + open(os.path.join(HERE, "heartbeat.py")).read()
        found = set(re.findall(r'op"?\)? == "([a-z_]+)"', src))
        for group in re.findall(r'"op"\) in \(([^)]*)\)', src):
            found |= set(re.findall(r'"([a-z_]+)"', group))
        return found | {"reveal", "get", "decrypt", "show", "owned_get", "owned_show", "read"}

    def registry_routes(self):
        """Read from registry_door.py, so a new route is covered."""
        src = open(os.path.join(HERE, "registry_door.py")).read()
        table = re.search(r'route = \{(.*?)\}', src, re.S).group(1)
        return set(re.findall(r'path == "([a-z]+)"', src)) | set(re.findall(r'"([a-z]+)": self\.', table))

    def registry_answers(self, fields):
        """Every registry route as a caller without the password would try it: no session, a made-up cookie and token,
        the right and a wrong Origin."""
        routes = self.registry_routes()
        self.assertTrue({"unlock", "lock", "list", "group", "show", "edit", "accept", "reject"} <= routes, routes)
        out = [repr(self.door("GET", "/registry")[1])]
        forged = {"Cookie": "__Host-keeper_registry=FAKE-forged", "X-Keeper-Registry": "FAKE-forged"}
        for route in sorted(routes):
            for origin, extra in ((ORIGIN, {}), (ORIGIN, forged), ("https://example.com", forged)):
                c = http.client.HTTPConnection("127.0.0.1", self.k.door.port, timeout=60)
                body = dict(fields, password="FAKE-not-the-password", rule="d2-example", offset=0,
                            fields={"level": "low"}, proposal=fields["request"])
                c.request("POST", "/api/registry/" + route, body=json.dumps(body).encode(),
                          headers=dict(extra, Origin=origin, **{"Content-Type": "application/json"}))
                r = c.getresponse()
                text = r.read().decode()
                self.assertNotEqual(r.status, 200, (route, origin, text))
                self.assertIsNone(r.getheader("Set-Cookie"), route)
                out.append(text)
                c.close()
        return out

    def test_no_op_and_no_door_route_returns_the_value(self):
        a = Authenticator()
        self.enrol(a)
        self.keep(a, "test vm", VALUE)
        rid = keeper_client.call({"op": "request_reveal", "name": "test vm", "client": "tester"}, sock=self.sock)["request"]
        ops = self.ops()
        self.assertTrue({"request_reveal", "reveal_status", "owned_import", "confirm", "attach", "status",
                         "card_propose", "registry_import"} <= ops, ops)
        self.k.registry.edit("owned:test vm", {"name": "test vm", "kind": "owned", "level": "low"}, "test")
        fields = {"name": "test vm", "request": rid, "handle": "test vm", "id": "test vm", "service": "test vm", "client": "tester",
                  "reason": "x", "ciphertext": self.sealed(OTHER)}
        fields.update(fields={"name": "test vm", "kind": "owned", "level": "low"}, cards=[], level="low")
        fields["id"] = "owned:test vm"
        seen = []
        for op in sorted(ops):
            try:
                seen.append(json.dumps(keeper_client.call(dict(fields, op=op), sock=self.sock)))
            except keeper_client.KeeperError as e:
                seen.append(str(e))
        for path in ("/api/state", "/", "/api/owned", "/api/reveal"):
            seen.append(repr(self.door("GET", path)[1]))
        for path, body in (("/api/challenge", {"act": "reveal", "name": "test vm"}), ("/api/act", {"act": {"act": "reveal", "name": "test vm", "request": None}, "credential": {}}),
                           ("/api/reveal", {"name": "test vm"})):
            seen.append(repr(self.door("POST", path, body)[1]))
        seen += self.registry_answers(dict(fields, name="test vm"))
        blob = "\n".join(seen)
        self.assertNotIn("FAKEpassw0rd", blob)
        self.assertNotIn("FAKE-vm-login", blob)


if __name__ == "__main__":
    unittest.main()
