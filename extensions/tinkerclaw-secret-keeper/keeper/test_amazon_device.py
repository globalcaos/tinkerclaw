"""2026-11-29: the Amazon device token in the vault. A form service ("inject": "form"), its guards, the refresh client
(install/amazon-device-refresh.py) end to end, and import_env.py --json. Scratch only: generated age keys, FAKE values,
a local fake amazon.es over HTTPS.
"""
import http.client
import http.server
import json
import os
import shutil
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import import_env  # noqa: E402
import keeper_client  # noqa: E402
import keeperd  # noqa: E402
import test_keeperd as tk  # noqa: E402  (helpers only: keypair, AGE, TOKEN)

REFRESH = "Atnr|EwICIFAKEkeeperRefreshAbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_FAKEFAKE"
COOKIE = "Atza|EwICIFAKEcookieFromTheExchangeAbCdEfGhIjKlMnOpQrStUvWxYz0123FAKE"
SESSION_ID = "FAKE-262-1234567"
CLIENT = os.path.join(HERE, "..", "install", "amazon-device-refresh.py")
FIELDS = {"app_name": "Audible", "app_version": "4.60", "requested_token_type": "auth_cookies",
          "source_token_type": "refresh_token", "domain": ".amazon.es"}
FORM = {"app_name": ["Audible"], "app_version": None, "requested_token_type": ["auth_cookies"],
        "source_token_type": ["refresh_token"], "domain": [".amazon.es"]}


def read_json(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def read_text(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


class FakeAmazon:
    """/ap/exchangetoken/cookies and /auth/token as audible 0.13.1 reads them; /ap/echo quotes the token back."""

    def __init__(self, cert, key):
        self.seen = []
        up = self

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def reply(self, code, obj, extra=None):
                out = json.dumps(obj).encode()
                self.send_response(code)
                for k, v in (extra or {}).items():
                    self.send_header(k, v)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n else b""
                form = urllib.parse.parse_qs(raw.decode("ascii"), keep_blank_values=True)
                up.seen.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "raw": raw, "form": form,
                                "lengths": self.headers.get_all("Content-Length") or []})
                tok = (form.get("source_token") or [""])[0]
                if self.path == "/ap/exchangetoken/cookies":
                    if tok != REFRESH or form.get("requested_token_type") != ["auth_cookies"]:
                        return self.reply(400, {"response": {"error": {"code": "InvalidValue", "message": "FAKE refused"}}})
                    return self.reply(200, {"response": {"tokens": {"cookies": {".amazon.es": [
                        {"Name": "at-acbes", "Value": '"%s"' % COOKIE, "Expires": "x"},
                        {"Name": "session-id", "Value": SESSION_ID}]}}}, "request_id": "FAKE"})
                if self.path == "/auth/token":
                    if tok != REFRESH or form.get("requested_token_type") != ["access_token"]:
                        return self.reply(400, {"error": "invalid_grant"})
                    return self.reply(200, {"access_token": "Atna|FAKEaccess", "expires_in": 3600})
                if self.path == "/ap/echo":  # a vendor that quotes the token in its error, plain and form-encoded
                    enc = urllib.parse.quote_plus(tok)
                    return self.reply(400, {"message": "bad source_token %s (%s)" % (tok, enc)}, {"X-Echo": tok, "X-Echo-Enc": enc})
                self.reply(404, {})

        class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        self.srv = S(("127.0.0.1", 0), H)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        self.srv.socket = ctx.wrap_socket(self.srv.socket, server_side=True)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def stop(self):
        self.srv.shutdown()
        self.srv.server_close()


def form_service(port, routes, form=None, daily=50):
    return {"host": "localhost:%d" % port, "inject": "form", "form_field": "source_token", "form": form or FORM,
            "methods": ["POST"], "paths": [r[1] for r in routes], "routes": routes, "tier": "A", "rate_per_min": 1000,
            "daily_max": {"calls": daily, "_why": "test"}, "d2_rules": ["d2-amazon-refresh-token"], "env": "AMAZON_DEVICE_REFRESH_TOKEN"}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-amazon-")
        self.keeper_key, kp = tk.keypair(self.tmp, "keeper")
        _, rp = tk.keypair(self.tmp, "recovery")
        self.rcpt = os.path.join(self.tmp, "recipients.txt")
        with open(self.rcpt, "w") as f:
            f.write(kp + "\n" + rp + "\n")
        self.cert, self.certkey = os.path.join(self.tmp, "c.pem"), os.path.join(self.tmp, "k.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", self.certkey, "-out", self.cert, "-days", "1",
                        "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], check=True, capture_output=True)
        self.up = FakeAmazon(self.cert, self.certkey)
        token_form = dict(FORM, requested_token_type=["access_token"])
        token_form.pop("domain")
        cat = {"services": {
            "amazon-device": form_service(self.up.port, [["POST", "/ap/exchangetoken/cookies", []], ["POST", "/ap/echo", []]]),
            "amazon-device-token": form_service(self.up.port, [["POST", "/auth/token", []]], token_form),
            "amazon-capped": form_service(self.up.port, [["POST", "/ap/exchangetoken/cookies", []]], daily=2),
        }}
        self.catalogue = os.path.join(self.tmp, "catalogue.json")
        with open(self.catalogue, "w") as f:
            json.dump(cat, f)
        self.tokens = os.path.join(self.tmp, "client-tokens")
        with open(self.tokens, "w") as f:
            f.write("# name token\ntester %s\n" % tk.TOKEN)
        self.sock = os.path.join(self.tmp, "k.sock")
        self.cfg = dict(keeperd.DEFAULTS, state_dir=os.path.join(self.tmp, "state"), key=self.keeper_key, recipients=self.rcpt,
                        bind_uids=[0, os.getuid()], socket=self.sock, socket_group=None, proxy_port=0, catalogue=self.catalogue,
                        client_tokens=self.tokens, allowed_uids=[os.getuid()], age_bin=tk.AGE,
                        rules=os.path.join(HERE, "..", "rules", "detectors.json"), cafile=self.cert,
                        liveness_file=os.path.join(self.tmp, "liveness.json"), proxy_socket="")
        os.makedirs(self.cfg["state_dir"])
        self.k = keeperd.Keeper(self.cfg).start()

    def tearDown(self):
        for x in (self.k, self.up):
            try:
                x.stop()
            except Exception:
                pass
        shutil.rmtree(self.tmp, ignore_errors=True)

    def adopt(self, services=("amazon-device",), hid="amzndevc"):
        p = os.path.join(self.tmp, hid + ".age")
        args = [tk.AGE]
        for r in read_text(self.rcpt).split():
            args += ["-r", r]
        subprocess.run(args + ["-o", p], input=REFRESH.encode(), check=True)
        self.assertTrue(keeper_client.confirm(hid, p, {"detector": "d2-amazon-refresh-token", "source": "test"}, sock=self.sock))
        for s in services:
            self.assertTrue(keeper_client.attach(hid, s, sock=self.sock), s)

    def post(self, path, body, ctype="application/x-www-form-urlencoded", headers=None):
        c = http.client.HTTPConnection("127.0.0.1", self.k.port, timeout=30)
        h = {"X-Keeper-Client": tk.TOKEN, "Content-Type": ctype}
        h.update(headers or {})
        c.request("POST", path, body=body, headers=h)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, data, dict(r.getheaders())

    def state_text(self, http_lines=0):
        """The keeper's state and ledger as text. The ledger line of a call is written after its answer is sent, so a
        test that needs it waits for `http_lines` proxy lines (up to 5 s)."""
        ledger = os.path.join(self.cfg["state_dir"], "ledger.tsv")
        for _ in range(50):
            try:
                with open(ledger, encoding="utf-8") as f:
                    if sum(1 for line in f if "\thttp\t" in line) >= http_lines:
                        break
            except OSError:
                pass
            time.sleep(0.1)
        out = ""
        for dp, _, fn in os.walk(self.cfg["state_dir"]):
            for n in fn:
                if not n.endswith(".age"):
                    with open(os.path.join(dp, n), encoding="utf-8", errors="replace") as f:
                        out += f.read()
        return out


class TestFormInjection(Base):
    def test_the_token_goes_into_its_form_field_only(self):
        self.adopt()
        st, data, _ = self.post("/amazon-device/ap/exchangetoken/cookies", urllib.parse.urlencode(FIELDS),
                                ctype="application/x-www-form-urlencoded; charset=UTF-8",
                                headers={"Authorization": "Bearer FAKE-client-auth", "Content-Encoding": "identity"})
        self.assertEqual(st, 200, data)
        seen = self.up.seen[-1]
        self.assertEqual(seen["form"]["source_token"], [REFRESH], "the keeper placed the vault value")
        self.assertEqual({k: v[0] for k, v in seen["form"].items() if k != "source_token"}, FIELDS, "the client's fields pass unchanged")
        self.assertNotIn("authorization", seen["headers"])
        self.assertNotIn("x-keeper-client", seen["headers"])
        self.assertEqual(seen["headers"]["content-type"], "application/x-www-form-urlencoded")
        self.assertEqual(int(seen["headers"]["content-length"]), len(seen["raw"]))
        self.assertTrue(all(REFRESH not in v for v in seen["headers"].values()), "never in a header")
        self.assertIn(COOKIE.encode(), data, "the answer (the minted cookies) comes back")
        self.assertNotIn(REFRESH.encode(), data)

    def test_a_client_length_header_in_any_case_never_travels_beside_the_keepers(self):
        """The keeper appends the key field, so the body it sends is longer than the client's. A client that writes its
        own length header in lower case (http.client then sends no other) must not get it forwarded beside the keeper's:
        two different lengths upstream cut the body or are a smuggling doubt."""
        self.adopt()
        body = urllib.parse.urlencode(FIELDS)
        st, data, _ = self.post("/amazon-device/ap/exchangetoken/cookies", body, headers={"content-length": str(len(body))})
        self.assertEqual(st, 200, data)
        seen = self.up.seen[-1]
        self.assertEqual(seen["lengths"], [str(len(seen["raw"]))], "one length header upstream, the keeper's")
        self.assertEqual(seen["form"]["source_token"], [REFRESH])

    def test_the_client_cannot_shape_what_the_token_is_exchanged_for(self):
        self.adopt()
        good = dict(FIELDS)
        cases = [
            ("the key field itself", urllib.parse.urlencode(dict(good, source_token="FAKE-mine")), 403),
            ("the key field, encoded name", urllib.parse.urlencode(good) + "&source%5Ftoken=FAKE", 403),
            ("a field not on the list", urllib.parse.urlencode(dict(good, requested_extra="1")), 403),
            ("a pinned field, other value", urllib.parse.urlencode(dict(good, requested_token_type="access_token")), 403),
            ("a pinned domain, other value", urllib.parse.urlencode(dict(good, domain=".amazon.com")), 403),
            ("a repeated field", urllib.parse.urlencode(good) + "&domain=.amazon.es", 403),
            ("a ; separator", urllib.parse.urlencode(good) + ";source_token=FAKE", 403),
            ("a field without =", urllib.parse.urlencode(good) + "&loose", 400),
            ("not ASCII", urllib.parse.urlencode(good).encode() + "&app_version=é".encode("utf-8"), 400),
            ("too large", urllib.parse.urlencode(dict(good, app_version="9" * 20000)), 413),
        ]
        for why, body, want in cases:
            st, data, _ = self.post("/amazon-device/ap/exchangetoken/cookies", body)
            self.assertEqual(st, want, why)
            self.assertNotIn(b"FAKE", data, why)
        self.assertEqual(self.post("/amazon-device/ap/exchangetoken/cookies", json.dumps(FIELDS), ctype="application/json")[0], 415)
        self.assertEqual(self.post("/amazon-device/ap/exchangetoken/cookies", urllib.parse.urlencode(FIELDS),
                                   headers={"Content-Encoding": "gzip"})[0], 415)
        self.assertEqual(self.post("/amazon-device/ap/other", urllib.parse.urlencode(FIELDS))[0], 403)
        c = http.client.HTTPConnection("127.0.0.1", self.k.port, timeout=10)
        c.request("GET", "/amazon-device/ap/exchangetoken/cookies", headers={"X-Keeper-Client": tk.TOKEN})
        self.assertEqual(c.getresponse().status, 405)
        c.close()
        self.assertEqual(self.post("/amazon-device/ap/exchangetoken/cookies", urllib.parse.urlencode(FIELDS),
                                   headers={"X-Keeper-Client": "FAKE-wrong"})[0], 401)
        self.assertEqual(self.up.seen, [], "no refused request reached Amazon")

    def test_an_echo_of_the_token_is_masked_plain_and_form_encoded(self):
        self.adopt()
        st, data, headers = self.post("/amazon-device/ap/echo", urllib.parse.urlencode(FIELDS))
        self.assertEqual(st, 400)
        self.assertNotIn(REFRESH.encode(), data)
        self.assertNotIn(urllib.parse.quote_plus(REFRESH).encode(), data)
        self.assertNotIn("X-Echo", headers)
        self.assertNotIn("X-Echo-Enc", headers)
        self.assertIn("key echo masked", self.state_text(http_lines=1))

    def test_the_daily_ceiling_holds(self):
        self.adopt(("amazon-capped",))
        for _ in range(2):
            self.assertEqual(self.post("/amazon-capped/ap/exchangetoken/cookies", urllib.parse.urlencode(FIELDS))[0], 200)
        self.assertEqual(self.post("/amazon-capped/ap/exchangetoken/cookies", urllib.parse.urlencode(FIELDS))[0], 429)
        self.assertEqual(len(self.up.seen), 2)

    def test_one_value_serves_the_token_route_too(self):
        # the route the catalogue leaves out (no consumer calls it): a second service on the same value would work
        self.adopt(("amazon-device", "amazon-device-token"))
        body = urllib.parse.urlencode({k: v for k, v in dict(FIELDS, requested_token_type="access_token").items() if k != "domain"})
        st, data, _ = self.post("/amazon-device-token/auth/token", body)
        self.assertEqual(st, 200, data)
        self.assertEqual(self.up.seen[-1]["form"]["requested_token_type"], ["access_token"])

    def test_no_value_in_the_ledger_or_state(self):
        self.adopt()
        self.post("/amazon-device/ap/exchangetoken/cookies", urllib.parse.urlencode(FIELDS))
        self.post("/amazon-device/ap/exchangetoken/cookies", urllib.parse.urlencode(dict(FIELDS, source_token="FAKE-mine")))
        text = self.state_text(http_lines=2)
        self.assertIn("\tamazon-device\tPOST\t/ap/exchangetoken/cookies\t200", text)
        for v in (REFRESH, urllib.parse.quote_plus(REFRESH), COOKIE, "FAKE-mine"):
            self.assertNotIn(v, text)


class TestRefreshClient(Base):
    def run_client(self, token=tk.TOKEN, session=True):
        tok = os.path.join(self.tmp, "amazon-device.token")
        with open(tok, "w") as f:
            f.write(token + "\n")
        sess = os.path.join(self.tmp, "amazon-es.session.json")
        if session:
            with open(sess, "w") as f:
                json.dump({"capturedAt": "x", "userAgent": "FAKE-agent/1.0", "source": "tab", "cookies": [{"name": "old", "value": "FAKE-old"}]}, f)
            os.chmod(sess, 0o600)
        env = dict(os.environ, KEEPER_PROXY="http://127.0.0.1:%d" % self.k.port, KEEPER_TOKEN_FILE=tok, AMAZON_SESSION_FILE=sess)
        r = subprocess.run([sys.executable, "-I", CLIENT], env=env, capture_output=True, text=True, timeout=60)
        return r, sess

    def test_refresh_writes_the_session_and_prints_names_only(self):
        self.adopt()
        r, sess = self.run_client()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("2 cookies: at-acbes, session-id", r.stdout)
        for out in (r.stdout, r.stderr):
            for v in (REFRESH, COOKIE, SESSION_ID, tk.TOKEN):
                self.assertNotIn(v, out)
        s = read_json(sess)
        self.assertEqual(s["userAgent"], "FAKE-agent/1.0")
        self.assertEqual({c["name"]: c["value"] for c in s["cookies"]}, {"at-acbes": COOKIE, "session-id": SESSION_ID})
        self.assertEqual(os.stat(sess).st_mode & 0o777, 0o600)
        self.assertEqual([x for x in os.listdir(self.tmp) if x.startswith(".amazon-session-")], [], "no temporary file left")

    def test_the_client_source_never_holds_a_token_value(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("amazon_device_refresh", CLIENT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self.assertNotIn("source_token", mod.FIELDS, "the key field is the keeper's; the client never names it")
        self.assertEqual(mod.FIELDS, FIELDS, "what the catalogue's pins expect")
        self.assertNotIn("device.json", read_text(CLIENT), "the plain token file is not read")

    def test_a_keeper_refusal_is_exit_2_and_leaves_the_session(self):
        self.adopt()
        r, sess = self.run_client(token="FAKE-wrong-token")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("the keeper answered 401: unknown client", r.stderr)
        self.assertNotIn("FAKE-wrong-token", r.stderr)
        self.assertEqual(read_json(sess)["cookies"], [{"name": "old", "value": "FAKE-old"}])

    def test_an_amazon_refusal_is_exit_3(self):
        hid = "amzndevx"  # a value Amazon does not accept: the fake answers 400 with an error code
        p = os.path.join(self.tmp, hid + ".age")
        args = [tk.AGE]
        for rr in read_text(self.rcpt).split():
            args += ["-r", rr]
        subprocess.run(args + ["-o", p], input=REFRESH.replace("FAKEkeeper", "FAKEother").encode(), check=True)
        self.assertTrue(keeper_client.confirm(hid, p, {"detector": "d2-amazon-refresh-token"}, sock=self.sock))
        self.assertTrue(keeper_client.attach(hid, "amazon-device", sock=self.sock))
        r, sess = self.run_client()
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertIn("error code InvalidValue", r.stderr)
        self.assertNotIn("FAKE refused", r.stderr, "Amazon's message text is not shown")

    def test_a_down_keeper_is_exit_2(self):
        self.k.stop()
        r, _ = self.run_client()
        self.assertEqual(r.returncode, 2, r.stderr)

    def test_no_session_file_is_exit_4(self):
        r, _ = self.run_client(session=False)
        self.assertEqual(r.returncode, 4, r.stderr)


class TestCatalogue(unittest.TestCase):
    def test_the_shipped_entry_loads_and_takes_the_real_token_shape(self):
        cat = read_json(os.path.join(HERE, "catalogue.json"))["services"]
        s = cat["amazon-device"]
        self.assertIsNone(keeperd.catalogue_problem(s))
        self.assertEqual(s["routes"], [["POST", "/ap/exchangetoken/cookies", []]], "only the call refresh.py makes")
        self.assertNotIn("source_token", s["form"])
        detect, det = keeperd.load_detectors(os.path.join(HERE, "..", "rules", "detectors.json"))
        shaped = "Atnr|" + ("FAKE" + "aB3-_x") * 39 + "F"  # the live token's length (396) and alphabet, made up
        self.assertEqual(len(shaped), 396)
        spans = [x for x in detect.detect(shaped, det) if x["rule"] in s["d2_rules"]]
        self.assertEqual([(x["start"], x["end"]) for x in spans], [(0, 396)], "binding needs the whole value to match")

    def test_malformed_form_services_are_refused_at_load(self):
        base = form_service(1, [["POST", "/x", []]])
        bad = [
            dict(base, header="X-Key", template="{key}"),  # two places for the key
            dict(base, form=dict(FORM, source_token=None)),  # the key field on the client's list
            dict(base, form_field="bad field"),
            dict(base, form={"app_name": []}),  # an empty pin list
            dict(base, form={"app_name": "Audible"}),  # a pin that is not a list
            dict(base, inject="json"),
        ]
        for s in bad:
            self.assertIsNotNone(keeperd.catalogue_problem(s), s)
        self.assertIsNone(keeperd.catalogue_problem(base))
        self.assertIsNone(keeperd.catalogue_problem({"paths": ["/x"]}), "a header service: its header is checked at load")


class TestImportJson(unittest.TestCase):
    def test_a_json_field_is_imported_and_bound_without_reading_env(self):
        tmp = tempfile.mkdtemp(prefix="keeper-import-")
        try:
            kk, kp = tk.keypair(tmp, "keeper")
            _, rp = tk.keypair(tmp, "recovery")
            rcpt = os.path.join(tmp, "r.txt")
            with open(rcpt, "w") as f:
                f.write(kp + "\n" + rp + "\n")
            dev = os.path.join(tmp, "device.json")
            with open(dev, "w") as f:
                json.dump({"refresh_token": REFRESH, "serial": "FAKE"}, f)
            env = os.path.join(tmp, ".env")
            with open(env, "w") as f:
                f.write("# moved from openclaw.json by move-config-keys.py X\nOTHER_API_KEY=FAKE-other-value-123\n")
            cat = os.path.join(tmp, "catalogue.json")
            with open(cat, "w") as f:
                json.dump({"services": {"amazon-device": {"env": "AMAZON_DEVICE_REFRESH_TOKEN", "tier": "A"},
                                        "other": {"env": "OTHER_API_KEY", "tier": "A"}}}, f)
            state = os.path.join(tmp, "state")
            os.makedirs(os.path.join(state, "vault"))
            out = subprocess.run([sys.executable, "-I", os.path.join(HERE, "import_env.py"), "--env", env, "--json", dev, "refresh_token",
                                  "AMAZON_DEVICE_REFRESH_TOKEN", "--state-dir", state, "--recipients", rcpt, "--catalogue", cat,
                                  "--age-bin", tk.AGE, "--owner", ""], capture_output=True, text=True, check=True).stdout
            self.assertIn("AMAZON_DEVICE_REFRESH_TOKEN", out)
            self.assertNotIn("OTHER_API_KEY", out, "--json alone imports only what it names")
            self.assertNotIn("FAKE", out)
            binds = read_json(os.path.join(state, "bindings.json"))
            self.assertEqual(sorted(binds), ["amazon-device"])
            got = subprocess.run([tk.AGE, "-d", "-i", kk, os.path.join(state, "vault", binds["amazon-device"] + ".age")],
                                 capture_output=True, check=True).stdout.decode()
            self.assertEqual(got, REFRESH)
            self.assertEqual(read_json(dev)["refresh_token"], REFRESH, "the source file is not changed")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
