"""Turn 11: the two repo scripts that read GEMINI_API_KEY take the keeper route when told to (scratch, fake proxy)."""
import http.server
import importlib.util
import json
import os
import socketserver
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
TOKEN = "FAKEgeminirouteToken0001"


def load(rel, name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(REPO, rel))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


USAGE = load("skills/token-panel-ultimate/scripts/gemini-usage-fetch.py", "gemini_usage_fetch")
NANO = load("skills/nano-banana-pro/scripts/generate_image.py", "nano_generate_image")


class FakeProxy:
    def __init__(self):
        self.seen = []
        px = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def answer(self):
                n = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(n)
                px.seen.append({"path": self.path, "token": self.headers.get("X-Keeper-Client"),
                                "key": self.headers.get("x-goog-api-key")})
                ok = self.headers.get("X-Keeper-Client") == TOKEN
                body = json.dumps({"models": [{"name": "models/gemini-fake"}]} if self.command == "GET"
                                  else {"usageMetadata": {"promptTokenCount": 1}}).encode()
                self.send_response(200 if ok else 401)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = answer

        self.srv = socketserver.TCPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()


class TestGeminiRoutes(unittest.TestCase):
    def setUp(self):
        self.px = FakeProxy()
        self.env = {"KEEPER_SERVICES": "apify,gemini", "KEEPER_PROXY": self.px.url, "KEEPER_CLIENT_TOKEN": TOKEN}
        self.saved = {k: os.environ.get(k) for k in self.env}

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.px.srv.shutdown()
        self.px.srv.server_close()

    def test_route_only_when_gemini_is_listed(self):
        for mod in (USAGE, NANO):
            self.assertEqual(mod.keeper_route(self.env), {"base": self.px.url + "/gemini", "headers": {"X-Keeper-Client": TOKEN}})
            self.assertIsNone(mod.keeper_route(dict(self.env, KEEPER_SERVICES="apify")))
            self.assertIsNone(mod.keeper_route(dict(self.env, KEEPER_CLIENT_TOKEN="")))

    def test_usage_fetch_goes_through_the_keeper_with_no_key(self):
        os.environ.update(self.env)
        self.assertEqual(USAGE.list_models("keeper-proxy"), ["gemini-fake"])
        USAGE.probe_model("keeper-proxy", "gemini-fake")
        self.assertEqual([s["path"] for s in self.px.seen], ["/gemini/v1beta/models", "/gemini/v1beta/models/gemini-fake:generateContent"])
        self.assertTrue(all(s["token"] == TOKEN and s["key"] is None for s in self.px.seen), "only the client token, no key")

    def test_usage_fetch_without_the_route_is_unchanged(self):
        os.environ["KEEPER_SERVICES"] = "apify"
        base, headers = USAGE._base_and_headers("FAKE-own-key")
        self.assertEqual((base, headers), ("https://generativelanguage.googleapis.com/v1beta", {"x-goog-api-key": "FAKE-own-key"}))


if __name__ == "__main__":
    unittest.main()
