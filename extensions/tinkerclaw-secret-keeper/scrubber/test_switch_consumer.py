"""switch-consumer.py on scratch: a FAKE config and .env, a fake proxy that wants the client token, stand-in validators."""
import http.server
import json
import os
import shutil
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import unittest

from test_adopt import keypair
import adopt

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(os.path.dirname(HERE), "install", "switch-consumer.py")
TOKEN = "FAKEclienttoken0123456789abcdef"
K_DEEP = "FAKE-deepinfra-switch-value-01"
K_OR = "sk-or-v1-FAKESWITCHFAKESWITCHFAKESWITCHFAKESW00"
K_OAI = "sk-proj-FAKESWITCHOPENAIFAKESWITCHOPENAIFAKESWITCH00"
K_APIFY = "apify_api_FAKESWITCHAPIFYFAKESWITCHAPIFY00"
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


def leaves(d, pre=""):
    out = {}
    for k, v in d.items():
        if isinstance(v, dict) and v:
            out.update(leaves(v, pre + k + "."))
        else:
            out[pre + k] = v
    return out


def env_names(text):
    return dict(ln.split("=", 1) for ln in text.splitlines() if "=" in ln and not ln.startswith("#"))


class Proxy:
    """Answers 200 on /<service>/... only with the right X-Keeper-Client, else 401; `mode = 'down'` answers 503."""

    def __init__(self):
        self.mode, self.seen = "ok", []
        px = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                px.seen.append((self.path, self.headers.get("X-Keeper-Client"), self.headers.get("Authorization")))
                code = 503 if px.mode == "down" else (200 if self.headers.get("X-Keeper-Client") == TOKEN else 401)
                self.send_response(code)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

        self.srv = socketserver.TCPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()


class TestSwitch(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-switch-")
        self.cfg = os.path.join(self.tmp, "openclaw.json")
        self.env = os.path.join(self.tmp, ".env")
        with open(self.cfg, "w") as f:
            json.dump({"env": {"OPENAI_API_KEY": "${OPENAI_API_KEY}", "OTHER": "1"},
                       "models": {"providers": {
                           "deepinfra": {"api": "openai-completions", "apiKey": "${DEEPINFRA_API_KEY}", "baseUrl": "https://api.deepinfra.com/v1/openai", "models": []},
                           "openrouter": {"apiKey": "${CFG_MODELS_PROVIDERS_OPENROUTER_APIKEY}", "baseUrl": "https://openrouter.ai/api/v1", "models": []},
                           "openai": {"baseUrl": "https://api.openai.com/v1", "models": []}}}}, f, indent=2)
        with open(self.env, "w") as f:
            f.write("DEEPINFRA_API_KEY=%s\nCFG_MODELS_PROVIDERS_OPENROUTER_APIKEY=%s\nOPENAI_API_KEY=%s\nAMAZON_SHOPPER_APIFY_TOKEN=%s\n" % (K_DEEP, K_OR, K_OAI, K_APIFY))
        os.chmod(self.env, 0o600)
        self.tokens = os.path.join(self.tmp, "client-tokens")
        with open(self.tokens, "w") as f:
            f.write("# name token\njarvis %s\n" % TOKEN)
        self.cat = os.path.join(HERE, "..", "keeper", "catalogue.json")
        self.val = os.path.join(self.tmp, "validate.py")
        with open(self.val, "w") as f:
            f.write(VALIDATE)
        self.dropins = os.path.join(self.tmp, "dropins")
        os.makedirs(self.dropins)
        self.proxy = Proxy()
        self.keeper_id, kp = keypair(self.tmp, "keeper")
        _, rp = keypair(self.tmp, "recovery")
        self.rcpt = os.path.join(self.tmp, "recipients.txt")
        with open(self.rcpt, "w") as f:
            f.write(kp + "\n" + rp + "\n")
        self.sealed_ledger = os.path.join(self.tmp, "state", "sealed.jsonl")

    def tearDown(self):
        self.proxy.srv.shutdown()
        self.proxy.srv.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_tool(self, *args):
        cmd = [sys.executable, TOOL, *args, "--config", self.cfg, "--tokens", self.tokens, "--proxy", self.proxy.url,
               "--catalogue", self.cat, "--state", os.path.join(self.tmp, "state.json"), "--dropins", self.dropins,
               "--validate-cmd", "%s %s" % (sys.executable, self.val), "--audit-cmd", "%s %s audit" % (sys.executable, self.val),
               "--liveness", os.path.join(self.tmp, "liveness.json"), "--recipients", self.rcpt,
               "--sealed-ledger", self.sealed_ledger]
        return subprocess.run(cmd, capture_output=True, text=True)

    def conf(self):
        return json.load(open(self.cfg))

    def envtext(self):
        return open(self.env).read()

    def no_value_in(self, text):
        for v in (K_DEEP, K_OR, K_OAI, K_APIFY, TOKEN):
            self.assertNotIn(v, text)

    def test_dry_run_changes_nothing_and_prints_no_value(self):
        before = (open(self.cfg).read(), self.envtext())
        r = self.run_tool("deepinfra", "--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.no_value_in(r.stdout + r.stderr)
        self.assertIn("openclaw.json models.providers.deepinfra.baseUrl = %s/deepinfra/v1/openai" % self.proxy.url, r.stdout)
        self.assertEqual((open(self.cfg).read(), self.envtext()), before)

    def test_the_dry_run_lists_every_field_the_apply_sets(self):
        """Turn 10: the deepinfra dry run did not say that --apply sets request.allowPrivateNetwork. Every field an apply
        changes in openclaw.json or .env must be in the dry run (and no value: the token is named, never shown)."""
        for service in ("deepinfra", "openrouter", "apify"):
            d = self.run_tool(service, "--dry-run")
            self.assertEqual(d.returncode, 0, d.stderr)
            self.no_value_in(d.stdout + d.stderr)
            cfg0, env0 = leaves(self.conf()), env_names(self.envtext())
            self.assertEqual(self.run_tool(service, "--apply").returncode, 0)
            cfg1, env1 = leaves(self.conf()), env_names(self.envtext())
            changed = ["openclaw.json " + k for k in sorted(set(cfg0) | set(cfg1)) if cfg0.get(k) != cfg1.get(k)]
            changed += [".env " + k for k in sorted(set(env0) | set(env1)) if env0.get(k) != env1.get(k)]
            self.assertTrue(changed, service)
            for field in changed:
                self.assertIn("    %s = " % field, d.stdout, "%s: the dry run does not list %s" % (service, field))
            self.assertEqual(self.run_tool(service, "--rollback").returncode, 0)

    def test_apply_provider_then_rollback(self):
        before = self.conf()["models"]["providers"]["deepinfra"]
        r = self.run_tool("deepinfra", "--apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.no_value_in(r.stdout + r.stderr)
        p = self.conf()["models"]["providers"]["deepinfra"]
        self.assertEqual(p["baseUrl"], self.proxy.url + "/deepinfra/v1/openai")
        self.assertEqual(p["apiKey"], "keeper-proxy")
        self.assertEqual(p["headers"], {"X-Keeper-Client": "${KEEPER_CLIENT_TOKEN}"})
        self.assertIn("KEEPER_CLIENT_TOKEN=%s" % TOKEN, self.envtext())
        self.assertEqual(stat.S_IMODE(os.stat(self.env).st_mode), 0o600)
        self.assertEqual(self.proxy.seen[-1], ("/deepinfra/v1/openai/models", TOKEN, None), "the live check sends the client token only")
        baks = [f for f in os.listdir(self.tmp) if ".bak-switch-" in f]
        self.assertEqual(len(baks), 2)
        self.assertTrue(all(stat.S_IMODE(os.stat(os.path.join(self.tmp, b)).st_mode) == 0o600 for b in baks))
        r = self.run_tool("deepinfra", "--rollback")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertEqual(self.conf()["models"]["providers"]["deepinfra"], before)

    def test_a_key_the_probe_marked_dead_is_not_switched(self):
        """Turn 09: the keeper publishes probe results; --apply refuses a dead key unless --allow-dead."""
        with open(os.path.join(self.tmp, "liveness.json"), "w") as f:
            json.dump({"services": {"openrouter": {"liveness": "dead", "checked_at": "2026-11-28T16:00:00Z", "probe_status": 401}}}, f)
        before_cfg, before_env = open(self.cfg).read(), self.envtext()
        r = self.run_tool("openrouter", "--apply")
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("dead", r.stdout)
        self.assertEqual((open(self.cfg).read(), self.envtext()), (before_cfg, before_env), "nothing changed")
        self.assertEqual([n for n in os.listdir(self.tmp) if ".bak-" in n], [], "not even a backup")
        d = self.run_tool("openrouter", "--dry-run")
        self.assertIn("key: dead", d.stdout)
        r = self.run_tool("openrouter", "--apply", "--allow-dead")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.no_value_in(r.stdout + r.stderr)

    def test_media_provider_gets_allow_private_and_a_reapply_keeps_the_originals(self):
        """Turn 09: deepinfra's audio needs request.allowPrivateNetwork to reach the loopback keeper. The live switch was
        applied by the turn-08 version (no field); re-applying must add it WITHOUT saving the proxy as the original."""
        before = self.conf()["models"]["providers"]["deepinfra"]
        self.assertEqual(self.run_tool("deepinfra", "--apply").returncode, 0)
        self.assertEqual(self.conf()["models"]["providers"]["deepinfra"]["request"], {"allowPrivateNetwork": True})
        # make it look like the turn-08 apply: no request field in the config, none in the saved state
        c = self.conf()
        c["models"]["providers"]["deepinfra"].pop("request")
        with open(self.cfg, "w") as f:
            json.dump(c, f, indent=2)
        stp = os.path.join(self.tmp, "state.json")
        st = json.load(open(stp))
        st["deepinfra"]["saved"].pop("request_allow_private")
        with open(stp, "w") as f:
            json.dump(st, f)
        r = self.run_tool("deepinfra", "--apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.conf()["models"]["providers"]["deepinfra"]["request"], {"allowPrivateNetwork": True})
        saved = json.load(open(stp))["deepinfra"]["saved"]
        self.assertEqual(saved["baseUrl"], "https://api.deepinfra.com/v1/openai", "the original survives a re-apply")
        self.assertEqual(self.run_tool("deepinfra", "--rollback").returncode, 0)
        self.assertEqual(self.conf()["models"]["providers"]["deepinfra"], before)

    def test_failed_live_check_puts_everything_back(self):
        before = (open(self.cfg).read(), self.envtext())
        self.proxy.mode = "down"
        r = self.run_tool("openrouter", "--apply")
        self.assertEqual(r.returncode, 5, r.stdout)
        self.assertIn("ROLLED BACK", r.stdout)
        self.assertEqual((open(self.cfg).read(), self.envtext()), before)

    def test_script_service_goes_into_keeper_services(self):
        self.assertEqual(self.run_tool("apify", "--apply").returncode, 0)
        self.assertIn("KEEPER_SERVICES=apify", self.envtext())
        self.assertEqual(self.run_tool("manus", "--apply").returncode, 0)
        self.assertRegex(self.envtext(), r"KEEPER_SERVICES='?apify,manus'?\n")  # dotenv strips the quotes a comma needs
        self.assertEqual(self.run_tool("apify", "--rollback").returncode, 0)
        self.assertIn("KEEPER_SERVICES=manus", self.envtext())

    def test_retire_needs_a_passing_apply_and_removes_only_that_name(self):
        r = self.run_tool("apify", "--retire")
        self.assertEqual(r.returncode, 3)
        self.assertIn(K_APIFY, self.envtext())
        self.assertEqual(self.run_tool("apify", "--apply").returncode, 0)
        r = self.run_tool("apify", "--retire")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.no_value_in(r.stdout)
        self.assertNotIn("AMAZON_SHOPPER_APIFY_TOKEN", self.envtext())
        self.assertIn(K_DEEP, self.envtext())

    def test_retire_seals_the_backups_that_hold_the_value(self):
        """Turn 09 (master decision 4): after a passing retire, every .bak-switch-*/.bak-keeper-* copy that still holds
        the retired value is age-encrypted to the recipients and the plain copy removed. Other backups are left alone."""
        old_keeper = os.path.join(self.tmp, ".env.bak-keeper-20261128T152918Z")
        with open(old_keeper, "w") as f:
            f.write("AMAZON_SHOPPER_APIFY_TOKEN=%s\n" % K_APIFY)
        unrelated = os.path.join(self.tmp, ".env.bak-20261009-210148")  # not made by the keeper tools: the plumber's
        with open(unrelated, "w") as f:
            f.write("AMAZON_SHOPPER_APIFY_TOKEN=%s\n" % K_APIFY)
        no_value = os.path.join(self.tmp, "openclaw.json.bak-switch-20200101T000000Z")
        with open(no_value, "w") as f:
            f.write("{}\n")
        self.assertEqual(self.run_tool("apify", "--apply").returncode, 0)
        r = self.run_tool("apify", "--retire")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.no_value_in(r.stdout + r.stderr)
        self.assertNotIn("WARN", r.stdout)
        holders = [n for n in os.listdir(self.tmp) if os.path.isfile(os.path.join(self.tmp, n))
                   and K_APIFY.encode() in open(os.path.join(self.tmp, n), "rb").read()]
        self.assertEqual(holders, [os.path.basename(unrelated)], "only the copy the tools did not make stays plain")
        sealed = sorted(n for n in os.listdir(self.tmp) if n.endswith(".age"))
        self.assertIn(os.path.basename(old_keeper) + ".age", sealed)
        self.assertTrue(any(n.startswith(".env.bak-switch-") for n in sealed))
        self.assertTrue(os.path.exists(no_value), "a backup without the value is left alone")
        for n in sealed:
            self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.tmp, n)).st_mode), 0o600)
        self.assertIn(K_APIFY.encode(), adopt.decrypt(os.path.join(self.tmp, os.path.basename(old_keeper) + ".age"), self.keeper_id))
        ledger = open(self.sealed_ledger).read()
        self.assertEqual(len(ledger.splitlines()), len(sealed))
        self.assertIn("retire apify", ledger)
        self.no_value_in(ledger)
        st = json.load(open(os.path.join(self.tmp, "state.json")))["apify"]
        self.assertTrue(st["retire_backup_env"].endswith(".age"))
        self.assertEqual(st["seal_errors"], 0)

    def test_retire_removes_the_env_block_re_export(self):
        self.assertEqual(self.run_tool("openai", "--apply").returncode, 0)
        r = self.run_tool("openai", "--retire")
        self.assertEqual(r.returncode, 3, "known direct consumers block without --force")
        r = self.run_tool("openai", "--retire", "--force")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertNotIn("OPENAI_API_KEY", self.conf()["env"])
        self.assertEqual(self.conf()["env"]["OTHER"], "1")
        self.assertNotIn("OPENAI_API_KEY=", self.envtext())

    def test_retire_refused_while_a_dropin_sets_the_key(self):
        self.assertEqual(self.run_tool("deepinfra", "--apply").returncode, 0)
        with open(os.path.join(self.dropins, "deepinfra.conf"), "w") as f:
            f.write("[Service]\nEnvironment=DEEPINFRA_API_KEY=FAKE-in-a-dropin\n")
        r = self.run_tool("deepinfra", "--retire", "--force")
        self.assertEqual(r.returncode, 3)
        self.assertIn("drop-in", r.stdout)
        self.assertIn(K_DEEP, self.envtext())

    def test_gemini_retire_is_refused_with_the_reason(self):
        # turn 12: gemini is a provider entry now (keeper/test_switch_gemini.py tests apply and rollback); only its
        # retire stays refused while the Live API and the batch scripts read the key
        r = self.run_tool("gemini", "--retire")
        self.assertEqual(r.returncode, 3)
        self.assertIn("Live API", r.stdout)


if __name__ == "__main__":
    unittest.main()
