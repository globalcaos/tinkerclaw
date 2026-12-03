"""Tests of the keeper daemon on scratch: generated age keys, FAKE values, a local fake upstream over HTTPS.

Covers: the key goes into the catalogue's header only; wrong service / method / path / tier refused; a redirect to
another host is not followed; unknown client token refused; wrong peer uid refused; attach rules; confirm take-over;
a streamed answer arrives chunk by chunk; nothing sensitive in the ledger; a restart keeps the vault; rate limit.
"""
import base64
import http.client
import http.server
import json
import os
import shutil
import socket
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
import keeper_client  # noqa: E402
import keeperd  # noqa: E402

AGE = os.environ.get("AGE_BIN") or shutil.which("age") or os.path.expanduser("~/.local/bin/age")
KEYGEN = os.path.join(os.path.dirname(AGE), "age-keygen")
FAKE_KEY = "sk-ant-api03-FAKEKEEPERFAKEKEEPERFAKEKEEPER"
FAKE_PASSWORD = "FAKE-just-a-password-77"
TOKEN = "FAKE-client-token-0123456789"


def keypair(d, name):
    k = os.path.join(d, name + ".key")
    subprocess.run([KEYGEN, "-o", k], check=True, capture_output=True)
    return k, subprocess.run([KEYGEN, "-y", k], check=True, capture_output=True, text=True).stdout.strip()



# turn 15: the encoded forms the fake vendor echoes; the tests look for these exact strings, never for key_forms()
ECHO_ENCODINGS = {
    "b64": lambda k: base64.b64encode(k), "b64nopad": lambda k: base64.b64encode(k).rstrip(b"="),
    "b64url": lambda k: base64.urlsafe_b64encode(k), "b64urlnopad": lambda k: base64.urlsafe_b64encode(k).rstrip(b"="),
    "b64in1": lambda k: base64.b64encode(b'{"k":"' + k + b'"}'),  # inside a larger blob: the other alignments
    "b64in2": lambda k: base64.b64encode(b'{"ke":"' + k + b'"}'),
    "b64urlin1": lambda k: base64.urlsafe_b64encode(b"?k=" + k).rstrip(b"="),
    "url": lambda k: urllib.parse.quote(k.decode() + "/", safe="").encode(),
    "hex": lambda k: k.hex().encode(), "HEX": lambda k: k.hex().upper().encode()}

class Upstream:
    """A local HTTPS server that records each request (path, headers) and answers by path."""

    def __init__(self, cert, key, other_port=None):
        self.seen = []
        self.upload_bytes = 0
        self.expected = FAKE_KEY  # the key /v2/auth accepts
        self.scope_missing = False  # turn 10: /me answers 403 naming a scope, like DeepInfra
        up = self

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_any(self):
                if self.path.startswith("/upload"):  # turn 09: read block by block and record progress
                    n, got = int(self.headers.get("Content-Length") or 0), 0
                    while got < n:
                        part = self.rfile.read(min(65536, n - got))
                        if not part:
                            break
                        got += len(part)
                        up.upload_bytes = got
                    up.seen.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": b"",
                                    "method": self.command, "length": got})
                    out = json.dumps({"received": got}).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                    return
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n) if n else b""
                up.seen.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body, "method": self.command})
                if self.path.startswith("/v2/auth") or self.path.startswith("/v2/public"):
                    ok = self.path.startswith("/v2/public") or self.headers.get("X-Fake-Key") == up.expected
                    out = b'{"probe": true}' if ok else b'{"error": "unauthorized"}'
                    self.send_response(200 if ok else 401)
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                    return
                if self.path.startswith("/v2/brave") or self.path.startswith("/me"):  # turn 10: vendor-specific refusals
                    k = self.headers.get("X-Fake-Key")
                    if self.path.startswith("/me"):  # DeepInfra-like: 401 without or with a wrong key, 403 for a scope
                        code, out = (401, b'{"detail": "Not authenticated"}') if k != up.expected else (
                            (403, b'{"detail": {"error": "this API key does not have the FAKE:read scope"}}') if up.scope_missing else (200, b"{}"))
                    elif self.path.startswith("/v2/brave-param"):  # Brave-like: a parameter complaint, even with a good key
                        code, out = 422, b'{"error": {"code": "VALIDATION"}}'
                    else:  # Brave-like: 422 for a wrong key (marker in the body) and for a missing one (another code)
                        code, out = (200, b"{}") if k == up.expected else (422, b'{"error": {"code": "FAKE_TOKEN_INVALID"}}' if k else b'{"error": {"code": "VALIDATION"}}')
                    self.send_response(code)
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                    return
                if self.path.startswith("/v2/echoenc-"):  # turn 15: the key ENCODED, split across two chunked writes
                    k = (self.headers.get("X-Fake-Key") or "").encode()
                    form = self.path[len("/v2/echoenc-"):]
                    enc = ECHO_ENCODINGS[form](k)
                    self.send_response(400)
                    self.send_header("X-Echo-Enc", enc.decode())
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    for part in (b'{"error": "bad key ' + enc[:len(enc) // 2], enc[len(enc) // 2:] + b'"}'):
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                        self.wfile.flush()
                        time.sleep(0.05)
                    self.wfile.write(b"0\r\n\r\n")
                    return
                if self.path.startswith("/v2/echosplit"):  # turn 14: the key in two chunked writes, split in the middle
                    k = (self.headers.get("X-Fake-Key") or "").encode()
                    self.send_response(400)
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    for part in (b'{"error": "bad key ' + k[:len(k) // 2], k[len(k) // 2:] + b'"}'):
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                        self.wfile.flush()
                        time.sleep(0.3)
                    self.wfile.write(b"0\r\n\r\n")
                    return
                if self.path.startswith("/v2/echo"):  # turn 14: a vendor that quotes the key back (body and header)
                    k = self.headers.get("X-Fake-Key") or ""
                    out = json.dumps({"error": "invalid key %s" % k}).encode()
                    self.send_response(401)
                    self.send_header("X-Echo", k)
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                    return
                if self.path.startswith("/redirect"):
                    self.send_response(302)
                    self.send_header("Location", "https://localhost:%d/steal" % (other_port or 1))
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if self.path.startswith("/sse"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    for i in range(3):
                        data = b"data: event %d\n\n" % i
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                        self.wfile.flush()
                        time.sleep(0.6)
                    self.wfile.write(b"0\r\n\r\n")
                    return
                out = json.dumps({"ok": True, "path": self.path}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            do_GET = do_POST = do_DELETE = do_any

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


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeperd-")
        self.keeper_key, kp = keypair(self.tmp, "keeper")
        self.recovery_key, rp = keypair(self.tmp, "recovery")
        self.third_key, tp = keypair(self.tmp, "third")
        self.third_pub = tp
        self.rcpt = os.path.join(self.tmp, "recipients.txt")
        with open(self.rcpt, "w") as f:
            f.write(kp + "\n" + rp + "\n")
        self.cert, self.certkey = os.path.join(self.tmp, "c.pem"), os.path.join(self.tmp, "k.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", self.certkey, "-out", self.cert, "-days", "1",
                        "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], check=True, capture_output=True)
        self.elsewhere = Upstream(self.cert, self.certkey)
        self.up = Upstream(self.cert, self.certkey, other_port=self.elsewhere.port)
        cat = {"services": {
            "fakeapi": {"host": "localhost:%d" % self.up.port, "header": "X-Fake-Key", "template": "{key}", "methods": ["GET", "POST"],
                        "paths": ["/ok", "/sse", "/redirect", "/upload", "/v1/items/*", "/v2/**"], "tier": "A", "rate_per_min": 1000, "d2_rules": ["d2-anthropic"]},
            "slowapi": {"host": "localhost:%d" % self.up.port, "header": "X-Fake-Key", "template": "{key}", "methods": ["GET"],
                        "paths": ["/ok"], "tier": "A", "rate_per_min": 3, "d2_rules": ["d2-anthropic"]},
            "crown": {"host": "localhost:%d" % self.up.port, "header": "X-Fake-Key", "template": "{key}", "methods": ["GET"],
                      "paths": ["/ok"], "tier": "B", "rate_per_min": 10, "d2_rules": ["d2-anthropic"]},
            "dailyapi": {"host": "localhost:%d" % self.up.port, "header": "X-Fake-Key", "template": "{key}", "methods": ["GET"],
                         "paths": ["/ok"], "tier": "A", "rate_per_min": 1000, "d2_rules": ["d2-anthropic"],
                         "daily_max": {"calls": 5, "_why": "test ceiling"}},
        }}
        self.catalogue = os.path.join(self.tmp, "catalogue.json")
        with open(self.catalogue, "w") as f:
            json.dump(cat, f)
        self.tokens = os.path.join(self.tmp, "client-tokens")
        with open(self.tokens, "w") as f:
            f.write("# name token\ntester %s\n" % TOKEN)
        self.sock = os.path.join(self.tmp, "k.sock")
        self.cfg = dict(keeperd.DEFAULTS, state_dir=os.path.join(self.tmp, "state"), key=self.keeper_key, recipients=self.rcpt,
                        bind_uids=[0, os.getuid()],  # turn 16: these tests play root's import; the Door path is tested apart
                        socket=self.sock, socket_group=None, proxy_port=0, catalogue=self.catalogue, client_tokens=self.tokens,
                        allowed_uids=[os.getuid()], age_bin=AGE, rules=os.path.join(HERE, "..", "rules", "detectors.json"), cafile=self.cert,
                        liveness_file=os.path.join(self.tmp, "liveness.json"))
        os.makedirs(self.cfg["state_dir"])
        self.k = keeperd.Keeper(self.cfg).start()

    def tearDown(self):
        for x in (self.k, self.up, self.elsewhere):
            try:
                x.stop()
            except Exception:
                pass
        shutil.rmtree(self.tmp, ignore_errors=True)

    def spool(self, hid, value, recipients=None):
        p = os.path.join(self.tmp, hid + ".age")
        args = [AGE]
        for r in recipients or open(self.rcpt).read().split():
            args += ["-r", r]
        subprocess.run(args + ["-o", p], input=value.encode(), check=True)
        return p

    def adopt_and_attach(self, hid="aaaabbbb", value=FAKE_KEY, service="fakeapi"):
        self.assertTrue(keeper_client.confirm(hid, self.spool(hid, value), {"detector": "d2-anthropic", "source": "test"}, sock=self.sock))
        self.assertTrue(keeper_client.attach(hid, service, sock=self.sock))

    def get(self, path, method="GET", headers=None, body=None):
        c = http.client.HTTPConnection("127.0.0.1", self.k.port, timeout=30)
        h = {"X-Keeper-Client": TOKEN}
        h.update(headers or {})
        c.request(method, path, body=body, headers=h)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, data, dict(r.getheaders())

    def ledger_and_files(self):
        out = ""
        for dp, _, fn in os.walk(self.cfg["state_dir"]):
            for n in fn:
                if not n.endswith(".age"):
                    out += open(os.path.join(dp, n), encoding="utf-8", errors="replace").read()
        return out


class TestProxy(Base):
    def test_key_goes_into_the_catalogue_header_only(self):
        self.adopt_and_attach()
        st, data, _ = self.get("/fakeapi/ok?q=FAKEQUERYSECRET", headers={"Authorization": "Bearer FAKE-client-auth", "X-Fake-Key": "FAKE-client-supplied", "Host": "evil.example"})
        self.assertEqual(st, 200, data)
        seen = self.up.seen[-1]
        self.assertEqual(seen["headers"]["x-fake-key"], FAKE_KEY)
        self.assertNotIn("authorization", seen["headers"], "a client Authorization header is never forwarded")
        self.assertNotIn("x-keeper-client", seen["headers"])
        self.assertEqual(seen["headers"]["host"], "localhost:%d" % self.up.port, "the host comes from the catalogue")
        self.assertNotIn(FAKE_KEY, seen["path"])
        self.assertNotIn(FAKE_KEY.encode(), data)

    def test_post_body_is_passed_through_unchanged(self):
        self.adopt_and_attach()
        st, _, _ = self.get("/fakeapi/v1/items/7", method="POST", body=b'{"x":"[[SECRET:aaaabbbb]]"}', headers={"Content-Type": "application/json"})
        self.assertEqual(st, 200)
        self.assertEqual(self.up.seen[-1]["body"], b'{"x":"[[SECRET:aaaabbbb]]"}', "the keeper never substitutes into a body")

    def test_refusals(self):
        self.adopt_and_attach()
        cases = [("/nope/ok", "GET", 404), ("/fakeapi/ok", "DELETE", 405), ("/fakeapi/other", "GET", 403),
                 ("/fakeapi/v1/items/../../ok", "GET", 403), ("/fakeapi/v1/items/%2e%2e", "GET", 403), ("/fakeapi//ok", "GET", 403),
                 ("/fakeapi/v1/items", "GET", 403), ("/crown/ok", "GET", 403)]
        for path, method, want in cases:
            st, _, _ = self.get(path, method=method)
            self.assertEqual(st, want, path)
        self.assertEqual(self.up.seen, [], "no refused request reached the upstream")
        self.assertEqual(self.get("/fakeapi/v2/a/b/c")[0], 200, "a final ** allows any rest")

    def test_unknown_or_missing_client_token(self):
        self.adopt_and_attach()
        for h in ({"X-Keeper-Client": "FAKE-wrong-token"}, {"X-Keeper-Client": ""}):
            c = http.client.HTTPConnection("127.0.0.1", self.k.port, timeout=10)
            c.request("GET", "/fakeapi/ok", headers=h)
            self.assertEqual(c.getresponse().status, 401)
            c.close()
        self.assertEqual(self.up.seen, [])

    def test_redirect_to_another_host_is_not_followed(self):
        self.adopt_and_attach()
        st, _, headers = self.get("/fakeapi/redirect")
        self.assertEqual(st, 302)
        self.assertEqual(self.elsewhere.seen, [], "the keeper never follows a redirect")
        self.assertTrue(headers.get("Location", "").endswith("/steal"))

    def test_streamed_answer_arrives_chunk_by_chunk(self):
        self.adopt_and_attach()
        c = http.client.HTTPConnection("127.0.0.1", self.k.port, timeout=30)
        t0 = time.monotonic()
        c.request("GET", "/fakeapi/sse", headers={"X-Keeper-Client": TOKEN})
        r = c.getresponse()
        first = r.read1(65536)
        t_first = time.monotonic() - t0
        rest = r.read()
        total = time.monotonic() - t0
        c.close()
        self.assertTrue(first.startswith(b"data: event 0"), first)
        self.assertLess(t_first, 1.0, "the first event must arrive before the upstream finished (total %.2f s)" % total)
        self.assertGreater(total, 1.5)
        self.assertIn(b"event 2", first + rest)

    def test_ledger_holds_no_value_and_no_query(self):
        self.adopt_and_attach()
        self.get("/fakeapi/ok?q=FAKEQUERYSECRET")
        self.get("/fakeapi/other?q=FAKEQUERYSECRET")
        text = self.ledger_and_files()
        self.assertNotIn(FAKE_KEY, text)
        self.assertNotIn("FAKEQUERYSECRET", text)
        self.assertIn("\thttp\ttester\tfakeapi\tGET\t/ok\t200\t", text)

    def test_rate_limit(self):
        """Turn 13: the window's clock is injected and the check is called directly, so a slow machine cannot change
        the outcome (an HTTP version of this test errored once under load)."""
        self.adopt_and_attach(service="slowapi")
        t = [1000.0]
        self.k.monotonic = lambda: t[0]

        def code():
            try:
                self.k.check("GET", "/slowapi/ok", TOKEN)
                return 200
            except keeperd.Refused as e:
                return e.status

        self.assertEqual([code() for _ in range(4)], [200, 200, 200, 429])
        t[0] += 59.9
        self.assertEqual(code(), 429, "still inside the 60 s window")
        t[0] += 0.2
        self.assertEqual(code(), 200, "the first calls have left the window")

    def test_restart_keeps_the_vault(self):
        self.adopt_and_attach()
        self.k.stop()
        self.k = keeperd.Keeper(self.cfg).start()
        self.assertEqual(self.get("/fakeapi/ok")[0], 200)
        st = keeper_client.status(sock=self.sock)
        self.assertEqual((st["vault_entries"], st["bound"]), (1, ["fakeapi"]))


class TestHealthz(Base):
    """Turn 10: keeper-status.sh pinged the proxy with no token and left `http - - GET - 401 unknown client` lines that
    read like an intruder (three at 18:02 on 2026-11-28). /healthz answers 200 with no body and no ledger line."""

    def ledger_text(self):
        p = os.path.join(self.cfg["state_dir"], "ledger.tsv")
        return open(p, encoding="utf-8").read() if os.path.exists(p) else ""

    def test_healthz_answers_without_a_token_and_leaves_no_line(self):
        for method in ("GET", "HEAD"):
            c = http.client.HTTPConnection("127.0.0.1", self.k.port, timeout=10)
            c.request(method, "/healthz")
            r = c.getresponse()
            self.assertEqual((r.status, r.read()), (200, b""), method)
            c.close()
        self.assertNotIn("\thttp\t", self.ledger_text())
        c = http.client.HTTPConnection("127.0.0.1", self.k.port, timeout=10)
        c.request("GET", "/healthz/x")
        self.assertEqual(c.getresponse().status, 401, "only the exact path is free")
        c.close()

    def test_the_status_script_uses_it(self):
        script = os.path.join(HERE, "..", "..", "..", "scripts", "keeper-status.sh")
        env = dict(os.environ, KEEPER_PROXY="http://127.0.0.1:%d" % self.k.port, KEEPER_RUN=self.tmp,
                   KEEPER_STATE=os.path.join(self.tmp, "nostate"), KEEPER_CONF=os.path.join(self.tmp, "none.json"),
                   KEEPER_SPOOL=os.path.join(self.tmp, "nospool"))
        r = subprocess.run(["bash", script], capture_output=True, text=True, timeout=60, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("answers (healthz 200)", r.stdout)
        self.assertNotIn("\thttp\t", self.ledger_text(), "the status call leaves no ledger line")


class TestDailyCeiling(Base):
    """Turn 10: rate_per_min alone lets a hijacker inside the catalogue spend all day. daily_max = calls per service per
    UTC day, counted by the keeper, kept across restarts, 429 past it; ledger lines at 80 % and when it is passed."""

    def ledger_text(self):
        p = os.path.join(self.cfg["state_dir"], "ledger.tsv")
        return open(p, encoding="utf-8").read() if os.path.exists(p) else ""

    def test_warning_refusal_restart_and_next_day(self):
        self.adopt_and_attach(service="dailyapi")
        self.assertEqual([self.get("/dailyapi/ok")[0] for _ in range(7)], [200] * 5 + [429] * 2)
        led = self.ledger_text()
        self.assertEqual(led.count("\tceiling\twarning\tdailyapi\t4\t5\n"), 1, "one line at 80 %")
        self.assertEqual(led.count("\tceiling\treached\tdailyapi\t5\t5\n"), 1, "one line when the ceiling is passed")
        self.assertIn("\t429\t0\tdaily ceiling\t", led)
        self.assertEqual(len([s for s in self.up.seen if s["path"] == "/ok"]), 5, "nothing past the ceiling went upstream")
        live = json.load(open(self.cfg["liveness_file"]))
        self.assertEqual((live["services"]["dailyapi"]["calls_today"], live["services"]["dailyapi"]["daily_max"]), (5, 5))
        self.assertEqual(live["day"], time.strftime("%Y-%m-%d", time.gmtime()))
        self.assertEqual(keeper_client.status(sock=self.sock)["liveness"]["dailyapi"]["calls_today"], 5)
        env = dict(os.environ, KEEPER_PROXY="http://127.0.0.1:%d" % self.k.port, KEEPER_RUN=self.tmp,
                   KEEPER_STATE=os.path.join(self.tmp, "nostate"), KEEPER_CONF=os.path.join(self.tmp, "none.json"))
        out = subprocess.run(["bash", os.path.join(HERE, "..", "..", "..", "scripts", "keeper-status.sh")], capture_output=True,
                             text=True, timeout=60, env=env).stdout
        self.assertRegex(out, r"dailyapi .* calls today 5 of 5")
        self.k.stop()
        self.k = keeperd.Keeper(self.cfg).start()
        self.assertEqual(self.get("/dailyapi/ok")[0], 429, "a restart does not reset the count")
        self.assertEqual(self.ledger_text().count("\tceiling\treached\t"), 1)
        self.k.daily.today = lambda: "2099-01-01"  # the next UTC day
        self.assertEqual(self.get("/dailyapi/ok")[0], 200)
        self.assertEqual(json.load(open(self.cfg["liveness_file"]))["services"]["dailyapi"]["calls_today"], 1)
        self.assertNotIn(FAKE_KEY, self.ledger_and_files())

    def test_no_ceiling_means_counted_only_and_a_bad_one_stops_the_start(self):
        self.adopt_and_attach()
        self.assertEqual([self.get("/fakeapi/ok")[0] for _ in range(3)], [200] * 3)
        self.assertEqual(json.load(open(self.cfg["liveness_file"]))["services"]["fakeapi"]["calls_today"], 3)
        cat = json.load(open(self.catalogue))
        cat["services"]["dailyapi"]["daily_max"] = {"calls": "lots"}
        with open(self.catalogue, "w") as f:
            json.dump(cat, f)
        with self.assertRaises(SystemExit):
            keeperd.Keeper(self.cfg)


class TestUploadStreams(Base):
    """Turn 09: an upload (DeepInfra audio) streams through the proxy; it is never held whole in the keeper."""

    def test_the_vendor_gets_the_start_before_the_client_has_sent_the_end(self):
        self.adopt_and_attach()
        total, half = 2 * 1024 * 1024, 1024 * 1024
        c = socket.create_connection(("127.0.0.1", self.k.port), timeout=30)
        c.sendall(("POST /fakeapi/upload HTTP/1.1\r\nHost: x\r\nX-Keeper-Client: %s\r\nContent-Length: %d\r\n"
                   "Content-Type: application/octet-stream\r\n\r\n" % (TOKEN, total)).encode())
        c.sendall(b"a" * half)
        deadline = time.time() + 10
        while self.up.upload_bytes < 256 * 1024 and time.time() < deadline:
            time.sleep(0.05)
        self.assertGreaterEqual(self.up.upload_bytes, 256 * 1024, "the keeper held the body instead of streaming it")
        self.assertLess(self.up.upload_bytes, total)
        c.sendall(b"b" * (total - half))
        resp = b""
        while b"received" not in resp:
            part = c.recv(65536)
            if not part:
                break
            resp += part
        c.close()
        self.assertIn(b" 200 ", resp.split(b"\r\n", 1)[0] + b" ")
        self.assertIn(b'"received": %d' % total, resp)
        self.assertEqual(self.up.seen[-1]["headers"]["x-fake-key"], FAKE_KEY)

    def test_a_body_over_the_cap_is_refused(self):
        """Refused on the declared length, before any body is read. The client sends the headers only: a client that
        writes the body races the keeper's close and gets a broken pipe (1 run in 7 on the Pi, turn 10)."""
        self.adopt_and_attach()
        self.k.cfg["max_body_mb"] = 1
        c = socket.create_connection(("127.0.0.1", self.k.port), timeout=30)
        c.sendall(("POST /fakeapi/upload HTTP/1.1\r\nHost: x\r\nX-Keeper-Client: %s\r\nContent-Length: %d\r\n\r\n"
                   % (TOKEN, 1024 * 1024 + 1)).encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            part = c.recv(65536)
            if not part:
                break
            resp += part
        c.close()
        self.assertTrue(resp.startswith(b"HTTP/1.1 413 "), resp[:40])
        self.assertEqual([s for s in self.up.seen if s["path"] == "/upload"], [])


class TestRpc(Base):
    def test_wrong_peer_uid_is_refused(self):
        self.k.stop()
        self.k = keeperd.Keeper(dict(self.cfg, allowed_uids=[os.getuid() + 12345])).start()
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.status(sock=self.sock)
        self.assertIn("403", str(e.exception))

    def test_allowed_uids_get_an_acl_entry_on_the_socket(self):
        """Turn 10: a uid in allowed_uids reaches the socket by a POSIX ACL entry, not only by the group (the services
        started before keeper-clients existed have no group). This host cannot make a second uid without root, so the
        proof is the ACL entry itself; the SO_PEERCRED gate is test_wrong_peer_uid_is_refused."""
        self.k.stop()
        other = 65534
        self.k = keeperd.Keeper(dict(self.cfg, allowed_uids=[os.getuid(), other])).start()
        acl = subprocess.run(["getfacl", "-n", "-p", self.sock], capture_output=True, text=True).stdout
        self.assertIn("user:%d:rw-" % other, acl)
        self.assertIn("user:%d:rw-" % os.getuid(), acl)
        self.assertNotIn("user:%d:" % (other - 1), acl, "a uid that is not allowed gets no entry")
        self.assertIn("other::---", acl)
        folder = subprocess.run(["getfacl", "-n", "-p", self.tmp], capture_output=True, text=True).stdout
        self.assertIn("user:%d:--x" % other, folder, "a folder closed to others lets the allowed uid through")
        self.assertTrue(keeper_client.status(sock=self.sock)["ok"])

    def test_confirm_takes_over_and_keeps_no_value_in_clear(self):
        p = self.spool("ccccdddd", FAKE_KEY)
        self.assertTrue(keeper_client.confirm("ccccdddd", p, {"detector": "d2-anthropic", "source": "scrubber"}, sock=self.sock))
        v = os.path.join(self.cfg["state_dir"], "vault", "ccccdddd.age")
        self.assertEqual(os.stat(v).st_mode & 0o777, 0o600)
        self.assertEqual(subprocess.run([AGE, "-d", "-i", self.recovery_key, v], capture_output=True).stdout, FAKE_KEY.encode(), "the recovery key opens the vault copy")
        self.assertNotIn(FAKE_KEY, self.ledger_and_files())
        self.assertTrue(keeper_client.confirm("ccccdddd", p, sock=self.sock), "idempotent")
        self.assertIn("ccccdddd", json.load(open(os.path.join(self.cfg["state_dir"], "index.json"))))

    def test_confirm_refuses_what_the_keeper_key_cannot_open(self):
        p = self.spool("eeeeffff", FAKE_KEY, recipients=[self.third_pub])
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.confirm("eeeeffff", p, sock=self.sock)
        self.assertIn("422", str(e.exception))
        self.assertFalse(os.path.exists(os.path.join(self.cfg["state_dir"], "vault", "eeeeffff.age")))

    def test_attach_rules(self):
        keeper_client.confirm("gggghhhh", self.spool("gggghhhh", FAKE_PASSWORD), sock=self.sock)
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.attach("gggghhhh", "fakeapi", sock=self.sock)
        self.assertIn("format check", str(e.exception))
        keeper_client.confirm("iiiijjjj", self.spool("iiiijjjj", FAKE_KEY), sock=self.sock)
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.attach("iiiijjjj", "crown", sock=self.sock)
        self.assertIn("tier B", str(e.exception))
        with self.assertRaises(keeper_client.KeeperError):
            keeper_client.attach("zzzzzzzz", "fakeapi", sock=self.sock)
        self.assertTrue(keeper_client.attach("iiiijjjj", "fakeapi", sock=self.sock))

    def test_there_is_no_reveal(self):
        self.adopt_and_attach()
        for op in ("reveal", "get", "decrypt"):
            with self.assertRaises(keeper_client.KeeperError):
                keeper_client.call({"op": op, "handle": "aaaabbbb"}, sock=self.sock)
        # turn 24: the owned-entry ops. owned_import is root's (403 here), request_reveal needs the Door (off here) and
        # answers an id, reveal_status answers one word. None returns a value; the full sweep over every op, with the
        # Door on and an owned entry present, is test_turn24_owned.TestNoValueFromZoneJ.
        for op in ("owned_import", "request_reveal"):
            with self.assertRaises(keeper_client.KeeperError):
                keeper_client.call({"op": op, "name": "aaaabbbb", "handle": "aaaabbbb", "client": "tester"}, sock=self.sock)
        out = keeper_client.call({"op": "reveal_status", "request": "aaaabbbb"}, sock=self.sock)
        self.assertEqual(out, {"ok": True, "status": "unknown"})
        self.assertNotIn(FAKE_KEY, json.dumps(out))

    def test_the_shipped_catalogue_loads(self):
        self.k.stop()
        self.k = keeperd.Keeper(dict(self.cfg, catalogue=os.path.join(HERE, "catalogue.json"))).start()
        st = keeper_client.status(sock=self.sock)
        self.assertEqual(st["services"], sorted(["brave", "openrouter", "openai", "anthropic", "apify", "manus", "deepinfra", "gemini", "openai-admin", "anthropic-admin",
                                                 "amazon-device"]))
        cat = json.load(open(os.path.join(HERE, "catalogue.json")))["services"]
        for name, s in cat.items():
            self.assertIsNotNone(keeperd.daily_max(s), "%s has no daily_max" % name)
            self.assertTrue(s["daily_max"].get("_why"), "%s: daily_max without its reason" % name)
            for p in s["paths"]:
                self.assertNotRegex(p, r"(?i)(^|/)(keys|api_keys|admin_api_keys|client_secrets|tokens|credentials|secrets|service_accounts)(/|$)", "%s allows a credential endpoint" % name)
            probe = s.get("probe") or {}
            if name == "brave":  # turn 10: the answer seen live for the dead key, and a parameter complaint
                self.assertEqual(keeperd.probe_verdict(probe, 422, b'{"code":"SUBSCRIPTION_TOKEN_INVALID"}', 422, b""), "dead")
                self.assertEqual(keeperd.probe_verdict(probe, 422, b'{"code":"VALIDATION"}', 422, b""), "unknown")
            if name == "deepinfra":  # turn 10: a key without account:read is not dead; the probe is not the public list
                self.assertEqual(keeperd.probe_verdict(probe, 403, b"this API key does not have the 'account:read' scope", 401, b""), "unknown")
                self.assertNotEqual(probe["path"], "/v1/openai/models")
            if probe:
                self.assertIsNone(keeperd.CREDENTIAL_PATH.search(probe["path"].split("?")[0]), name)
                if probe.get("route_path"):
                    self.assertIsNotNone(keeperd.path_allowed(probe["route_path"], s["paths"]), "%s route_path is a proxy path" % name)
                else:
                    self.assertIsNotNone(keeperd.path_allowed(probe["path"].split("?")[0], s["paths"]), "%s: switch-consumer checks this through the proxy" % name)

    def test_path_matcher(self):
        P = ["/a/*/c", "/d/**", "/e"]
        self.assertEqual(keeperd.path_allowed("/a/x/c", P), "/a/*/c")
        self.assertIsNone(keeperd.path_allowed("/a//c", P))
        self.assertIsNone(keeperd.path_allowed("/a/x/c/d", P))
        self.assertEqual(keeperd.path_allowed("/d", P), "/d/**")
        self.assertEqual(keeperd.path_allowed("/d/1/2", P), "/d/**")
        self.assertIsNone(keeperd.path_allowed("/e/f", P))
        self.assertIsNone(keeperd.path_allowed("/d/%2E%2E/x", P))


class TestProbe(Base):
    """Turn 08: which bound keys are alive, by a keyed GET and a keyless control GET. Status codes only."""

    def with_probe(self, path, **extra):
        cat = json.load(open(self.catalogue))
        cat["services"]["fakeapi"]["probe"] = dict({"path": path, "headers": {"X-Probe": "1"}}, **extra)
        cat["services"]["crown"]["probe"] = {"path": "/ok"}
        with open(self.catalogue, "w") as f:
            json.dump(cat, f)
        self.k.stop()
        self.k = keeperd.Keeper(self.cfg).start()

    def test_alive_dead_and_unknown(self):
        self.adopt_and_attach()
        self.with_probe("/v2/auth")
        res = keeper_client.call({"op": "probe"}, sock=self.sock)["results"]
        self.assertEqual(res["fakeapi"], {"liveness": "alive", "status": 200, "control": 401})
        sent = [s for s in self.up.seen if s["path"] == "/v2/auth"]
        self.assertEqual(len(sent), 2)
        self.assertEqual(sum(1 for s in sent if "x-fake-key" in s["headers"]), 1, "the control call carries no key")
        self.up.expected = "FAKE-another-key-the-vendor-wants"
        self.assertEqual(self.k.probe()["fakeapi"]["liveness"], "dead")
        self.with_probe("/v2/public")
        self.assertEqual(self.k.probe()["fakeapi"]["liveness"], "unknown", "an endpoint that answers without a key proves nothing")

    def test_a_vendor_status_means_dead_only_with_its_body_marker(self):
        """Turn 10: Brave answers 422 for a dead key (SUBSCRIPTION_TOKEN_INVALID in the body) and also 422 for a request it
        cannot validate with a good key. dead_statuses + dead_body tell them apart; 422 alone is not a verdict."""
        self.adopt_and_attach()
        self.with_probe("/v2/brave", dead_statuses=[422], dead_body="FAKE_TOKEN_INVALID")
        self.assertEqual(self.k.probe()["fakeapi"], {"liveness": "alive", "status": 200, "control": 422})
        self.up.expected = "FAKE-another-key-the-vendor-wants"
        self.assertEqual(self.k.probe()["fakeapi"]["liveness"], "dead")
        self.with_probe("/v2/brave-param", dead_statuses=[422], dead_body="FAKE_TOKEN_INVALID")
        self.assertEqual(self.k.probe()["fakeapi"]["liveness"], "unknown", "a parameter complaint is not a dead key")
        self.assertNotIn("FAKE_TOKEN_INVALID", self.ledger_and_files(), "the body is searched, never kept")

    def test_a_probe_outside_the_proxy_paths_and_a_missing_scope(self):
        """Turn 10: DeepInfra's model list answers without a key, so its probe is a free GET that needs the key and that
        the proxy does not offer. The keeper sends it itself; a client still gets 403 there. A 403 that names a missing
        scope says the key lacks that scope, not that it is dead."""
        self.adopt_and_attach()
        self.with_probe("/me", wrong_scope_body="does not have the")
        self.assertEqual(self.k.probe()["fakeapi"], {"liveness": "alive", "status": 200, "control": 401})
        self.assertEqual(self.get("/fakeapi/me")[0], 403, "the probe path is not a proxy path")
        self.up.scope_missing = True
        self.assertEqual(self.k.probe()["fakeapi"]["liveness"], "unknown")
        self.up.scope_missing = False
        self.up.expected = "FAKE-another-key-the-vendor-wants"
        self.assertEqual(self.k.probe()["fakeapi"]["liveness"], "dead")

    def test_index_and_ledger_hold_status_only(self):
        self.adopt_and_attach()
        self.with_probe("/v2/auth")
        keeper_client.call({"op": "probe", "services": ["fakeapi"]}, sock=self.sock)
        entry = json.load(open(os.path.join(self.cfg["state_dir"], "index.json")))["aaaabbbb"]
        self.assertEqual((entry["liveness"], entry["probe_status"]), ("alive", 200))
        self.assertIn("checked_at", entry)
        self.assertNotIn(FAKE_KEY, self.ledger_and_files())

    def test_liveness_is_published_world_readable_without_values(self):
        """Turn 09: switch-consumer.py and the plumber read this file; they have no socket group yet."""
        self.adopt_and_attach()
        self.with_probe("/v2/auth")
        lf = self.cfg["liveness_file"]
        self.assertEqual(json.load(open(lf))["services"]["fakeapi"]["liveness"], "unchecked", "written at start")
        self.k.probe()
        pub = json.load(open(lf))
        self.assertEqual(pub["services"]["fakeapi"]["liveness"], "alive")
        self.assertEqual(pub["services"]["fakeapi"]["probe_status"], 200)
        self.assertEqual(os.stat(lf).st_mode & 0o777, 0o644)
        raw = open(lf).read()
        self.assertNotIn(FAKE_KEY, raw)
        self.assertNotIn("aaaabbbb", raw, "no handle either")
        st = keeper_client.call({"op": "status"}, sock=self.sock)
        self.assertEqual(st["liveness"]["fakeapi"]["liveness"], "alive")

    def test_tier_b_and_missing_probe_are_not_called(self):
        self.adopt_and_attach()
        keeper_client.confirm("ccccdddd", self.spool("ccccdddd", FAKE_KEY), sock=self.sock)
        with open(os.path.join(self.cfg["state_dir"], "bindings.json")) as f:
            b = json.load(f)
        b["crown"] = "ccccdddd"
        with open(os.path.join(self.cfg["state_dir"], "bindings.json"), "w") as f:
            json.dump(b, f)
        self.with_probe("/v1/api-tokens")  # turn 10: a probe may leave the proxy paths, never for a credential endpoint
        res = self.k.probe()
        self.assertEqual(res["crown"]["liveness"], "not_probed")
        self.assertEqual(res["fakeapi"]["liveness"], "unknown")
        self.assertIn("credential", res["fakeapi"]["why"])
        self.assertEqual(self.up.seen, [], "nothing was sent upstream")

    def test_cli_prints_status_codes_only(self):
        import contextlib
        import io
        self.adopt_and_attach()
        self.with_probe("/v2/auth")
        cfgp = os.path.join(self.tmp, "keeperd.json")
        with open(cfgp, "w") as f:
            json.dump({k: v for k, v in self.cfg.items() if k in keeperd.DEFAULTS}, f)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(keeperd.main(["--config", cfgp, "probe"]), 0)
        self.assertIn("fakeapi          alive       keyed=200 control=401", buf.getvalue())
        self.assertNotIn(FAKE_KEY, buf.getvalue())


class TestScrubberConfirm(Base):
    """The scrubber asks the running keeper to confirm each adoption before it changes a store (turn 07)."""

    def scrub_twice(self, rcpt):
        sys.path.insert(0, os.path.join(HERE, "..", "scrubber"))
        import keeperconf
        import scrubberd
        sess = os.path.join(self.tmp, "stores", "agents", "main", "sessions")
        os.makedirs(sess, exist_ok=True)
        p = os.path.join(sess, "s.jsonl")
        with open(p, "w") as f:
            f.write(json.dumps({"type": "message", "message": {"role": "user", "content": "k " + FAKE_KEY}}) + "\n")
        cfgp = os.path.join(self.tmp, "scrub.json")
        with open(cfgp, "w") as f:
            json.dump({"recipients": rcpt, "spool": os.path.join(self.tmp, "spool"), "state_dir": os.path.join(self.tmp, "sstate"),
                       "backups_dir": os.path.join(self.tmp, "b"), "kill_switch": os.path.join(self.tmp, "STOP"), "keeper_socket": self.sock,
                       "roots": [os.path.join(self.tmp, "stores")], "classes": {"transcripts": "enforce"}}, f)
        clock = [1_800_000_000.0]
        scrubberd.Scrubber(keeperconf.load(cfgp), clock=lambda: clock[0]).run_pass()
        clock[0] += 301
        res = scrubberd.Scrubber(keeperconf.load(cfgp), clock=lambda: clock[0]).run_pass()
        return p, res

    def test_redaction_waits_for_the_keeper_and_lands_in_its_vault(self):
        p, res = self.scrub_twice(self.rcpt)
        text = open(p).read()
        self.assertNotIn(FAKE_KEY, text)
        hid = text.split("[[SECRET:")[1][:8]
        self.assertTrue(os.path.exists(os.path.join(self.cfg["state_dir"], "vault", hid + ".age")), "the keeper took the adoption over")
        self.assertEqual(json.load(open(os.path.join(self.cfg["state_dir"], "index.json")))[hid]["source"], "sessions")

    def test_the_keeper_refuses_and_the_store_is_not_changed(self):
        other = os.path.join(self.tmp, "other-recipients.txt")
        with open(other, "w") as f:  # the keeper's own key is NOT a recipient: the keeper cannot open the adoption
            f.write(self.third_pub + "\n" + open(self.rcpt).read().split()[1] + "\n")
        p, res = self.scrub_twice(other)
        self.assertIn(FAKE_KEY, open(p).read())
        self.assertEqual(res["counts"].get("transcripts.deferred.verify_failed"), 1)
        self.assertEqual(os.listdir(os.path.join(self.cfg["state_dir"], "vault")), [])

    def test_confirm_checks_the_content_when_a_hash_is_sent(self):
        import hashlib
        p = self.spool("kkkkmmmm", FAKE_KEY)
        with self.assertRaises(keeper_client.KeeperError) as e:
            keeper_client.confirm("kkkkmmmm", p, {"check_sha256": hashlib.sha256(b"something else").hexdigest()}, sock=self.sock)
        self.assertIn("does not hold", str(e.exception))
        self.assertTrue(keeper_client.confirm("kkkkmmmm", p, {"check_sha256": hashlib.sha256(FAKE_KEY.encode()).hexdigest()}, sock=self.sock))


class TestImport(Base):
    def test_import_from_env_block_extra_and_dropin(self):
        import contextlib
        import io
        import import_env
        envf = os.path.join(self.tmp, "dot.env")
        brave = "BSAFAKEIMPORTBRAVEFAKEIMPORTBRAVE01"
        openai = "sk-proj-FAKEIMPORTOPENAIFAKEIMPORTOPENAIFAKEIMPORTOPENAI00"
        deep = "FAKE-deepinfra-import-value-0001"
        with open(envf, "w") as f:
            f.write("OTHER=1\n# moved from openclaw.json by move-config-keys.py 20261128T152918Z\nBRAVE_API_KEY=%s\nOPENAI_API_KEY='%s'\nCFG_GATEWAY_AUTH_TOKEN=FAKE-gw\n# later\nDEEPINFRA_API_KEY=%s\nNOT_ASKED=FAKE-not-asked\n" % (brave, openai, deep))
        dropin = os.path.join(self.tmp, "gemini.conf")
        with open(dropin, "w") as f:
            f.write('[Service]\nEnvironment=GEMINI_API_KEY=AIzaFAKEIMPORTGEMINIFAKEIMPORTGEM00\nEnvironment="NODE_OPTIONS=--max-old-space-size=FAKE"\n')
        args = ["--env", envf, "--extra", "DEEPINFRA_API_KEY", "--dropin", dropin, "--state-dir", self.cfg["state_dir"], "--recipients", self.rcpt,
                "--catalogue", os.path.join(HERE, "catalogue.json"), "--age-bin", AGE, "--owner", ""]
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(import_env.main(args), 0)
        out = buf.getvalue()
        for v in (brave, openai, deep, "AIzaFAKEIMPORT", "FAKE-gw", "FAKE-not-asked", "max-old-space"):
            self.assertNotIn(v, out)
        self.assertIn("imported: 5", out)  # brave, openai, gateway token (no service), deepinfra, gemini
        self.assertNotIn("NODE_OPTIONS", out)
        self.assertNotIn("NOT_ASKED", out)
        binds = json.load(open(os.path.join(self.cfg["state_dir"], "bindings.json")))
        self.assertEqual(sorted(binds), ["brave", "deepinfra", "gemini", "openai"])
        got = subprocess.run([AGE, "-d", "-i", self.keeper_key, os.path.join(self.cfg["state_dir"], "vault", binds["openai"] + ".age")], capture_output=True).stdout
        self.assertEqual(got, openai.encode(), "quotes are removed and the keeper key opens it")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            import_env.main(args)
        self.assertIn("imported: 0", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
