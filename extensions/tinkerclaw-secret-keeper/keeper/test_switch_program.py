"""Turn 16: switch-consumer.py --program on scratch. A FAKE config and .env, a fake proxy that knows one legacy token
and two program tokens and answers /whoami, stand-in validators (the same as scrubber/test_switch_consumer.py)."""
import http.server
import json
import os
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(os.path.dirname(HERE), "install", "switch-consumer.py")
LEGACY = "FAKElegacytoken0123456789abcdef"
GW = "FAKEgatewaytoken0123456789abcdef"
SP = "FAKEspeechtoken0123456789abcdef"
IDS = {GW: ("gateway", ["deepinfra", "gemini", "openrouter"]), SP: ("speech", ["deepinfra"])}
VALIDATE = r'''
import json, os, re, sys
p = os.environ["OPENCLAW_CONFIG_PATH"]; env = {}
for line in open(os.path.join(os.path.dirname(p), ".env")):
    m = re.match(r"^([A-Z_][A-Z0-9_]*)=(.*)$", line.strip())
    if m: env[m.group(1)] = m.group(2).strip("'")
missing = [n for n in re.findall(r"\$\{([A-Z_][A-Z0-9_]*)\}", open(p).read()) if n not in env]
if sys.argv[1:] == ["audit"]: print("unresolved=%d" % len(missing))
else: sys.exit(1 if missing else 0)
'''


class Proxy:
    def __init__(self):
        px = self
        self.seen = []

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                tok = self.headers.get("X-Keeper-Client")
                px.seen.append((self.path, tok))
                if self.path == "/whoami":
                    if tok in IDS:
                        out = {"client": IDS[tok][0], "program": True, "status": "active", "services": IDS[tok][1]}
                    elif tok == LEGACY:
                        out = {"client": "jarvis", "program": False, "status": "legacy", "services": "every tier A service"}
                    else:
                        self.send_response(401)
                        self.send_header("Content-Length", "2")
                        self.end_headers()
                        self.wfile.write(b"{}")
                        return
                    body = json.dumps(out).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                code = 200 if tok == LEGACY or tok in IDS else 401
                self.send_response(code)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

        self.srv = socketserver.TCPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()


class TestSwitchProgram(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-switchp-")
        self.cfg = os.path.join(self.tmp, "openclaw.json")
        self.env = os.path.join(self.tmp, ".env")
        with open(self.cfg, "w") as f:
            json.dump({"models": {"providers": {"openrouter": {"apiKey": "${CFG_MODELS_PROVIDERS_OPENROUTER_APIKEY}",
                                                               "baseUrl": "https://openrouter.ai/api/v1", "models": []}}}}, f, indent=2)
        with open(self.env, "w") as f:
            f.write("CFG_MODELS_PROVIDERS_OPENROUTER_APIKEY=sk-or-v1-FAKESWITCHPROGRAMFAKESWITCHPROGRAM00\n")
        os.chmod(self.env, 0o600)
        self.tokens = os.path.join(self.tmp, "client-tokens")
        with open(self.tokens, "w") as f:
            f.write("# name token\njarvis %s\n" % LEGACY)
        self.pdir = os.path.join(self.tmp, "programs")
        os.makedirs(self.pdir)
        for tok, (name, _) in IDS.items():
            with open(os.path.join(self.pdir, name + ".token"), "w") as f:
                f.write(tok + "\n")
        self.val = os.path.join(self.tmp, "validate.py")
        with open(self.val, "w") as f:
            f.write(VALIDATE)
        os.makedirs(os.path.join(self.tmp, "dropins"))
        self.proxy = Proxy()

    def tearDown(self):
        self.proxy.srv.shutdown()
        self.proxy.srv.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_tool(self, *args):
        cmd = [sys.executable, TOOL, *args, "--config", self.cfg, "--tokens", self.tokens, "--proxy", self.proxy.url,
               "--catalogue", os.path.join(HERE, "catalogue.json"), "--state", os.path.join(self.tmp, "state.json"),
               "--dropins", os.path.join(self.tmp, "dropins"), "--validate-cmd", "%s %s" % (sys.executable, self.val),
               "--audit-cmd", "%s %s audit" % (sys.executable, self.val), "--liveness", os.path.join(self.tmp, "liveness.json"),
               "--program-dir", self.pdir]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        for t in (LEGACY, GW, SP):
            self.assertNotIn(t, r.stdout + r.stderr, "a token is never printed")
        return r

    def header(self):
        return json.load(open(self.cfg))["models"]["providers"]["openrouter"]["headers"]["X-Keeper-Client"]

    def envtext(self):
        return open(self.env).read()

    def test_apply_with_a_program_then_back_to_the_shared_token(self):
        self.assertEqual(self.run_tool("openrouter", "--apply").returncode, 0)
        self.assertEqual(self.header(), "${KEEPER_CLIENT_TOKEN}")
        r = self.run_tool("openrouter", "--apply", "--program", "gateway")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.header(), "${KEEPER_TOKEN_GATEWAY}")
        env = self.envtext()
        self.assertIn("KEEPER_TOKEN_GATEWAY=%s" % GW, env)
        self.assertIn("KEEPER_CLIENT_TOKEN=%s" % LEGACY, env, "the shared token stays for consumers not switched yet")
        self.assertIn(("/whoami", GW), self.proxy.seen)
        r = self.run_tool("openrouter", "--apply")  # the rollback of a program switch: re-apply without --program
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.header(), "${KEEPER_CLIENT_TOKEN}")
        st = json.load(open(os.path.join(self.tmp, "state.json")))["openrouter"]
        self.assertEqual(st["saved"]["baseUrl"], "https://openrouter.ai/api/v1", "the original values survive both re-applies")

    def test_a_token_that_is_not_that_program_writes_nothing(self):
        with open(os.path.join(self.pdir, "gateway.token"), "w") as f:
            f.write(SP + "\n")  # speech's token under gateway's name
        before_cfg, before_env = open(self.cfg).read(), self.envtext()
        r = self.run_tool("openrouter", "--apply", "--program", "gateway")
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertEqual((open(self.cfg).read(), self.envtext()), (before_cfg, before_env))

    def test_a_program_without_the_service_writes_nothing(self):
        r = self.run_tool("openrouter", "--apply", "--program", "speech")
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertNotIn("KEEPER_TOKEN_SPEECH", self.envtext())

    def test_env_only_for_the_speech_scripts_and_its_rollback(self):
        before_cfg = open(self.cfg).read()
        r = self.run_tool("deepinfra", "--apply", "--program", "speech", "--env-only")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("KEEPER_TOKEN_SPEECH=%s" % SP, self.envtext())
        self.assertEqual(open(self.cfg).read(), before_cfg, "openclaw.json untouched")
        self.assertEqual(self.run_tool("deepinfra", "--rollback", "--program", "speech", "--env-only").returncode, 0)
        self.assertNotIn("KEEPER_TOKEN_SPEECH", self.envtext())

    def test_a_missing_program_token_file_stops(self):
        os.remove(os.path.join(self.pdir, "gateway.token"))
        r = self.run_tool("openrouter", "--apply", "--program", "gateway")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("approve the program first", r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main()
