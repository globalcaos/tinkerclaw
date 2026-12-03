"""move-config-keys.py on a scratch copy with FAKE values; the validator is a stand-in that resolves ${NAME} from .env."""
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(os.path.dirname(HERE), "install", "move-config-keys.py")
K_OR = "sk-or-v1-FAKEMOVEFAKEMOVEFAKEMOVEFAKEMOVE00"
K_BRAVE = "BSAFAKEMOVEBRAVEFAKEMOVEBRAVE00"
K_TG = "123456789:" + "AAFAKEMOVETELEGRAMFAKEMOVETELEGRAM0"
K_NOTE = "ghp_" + "FAKEMOVENOTEFAKEMOVENOTEFAKEMOVE0000"
PASSWORD = "FAKE-gateway-pass-77"
VALIDATOR = r'''
import json, os, re, sys
p = os.environ["OPENCLAW_CONFIG_PATH"]; env = {}
for line in open(os.path.join(os.path.dirname(p), ".env")):
    m = re.match(r"^([A-Z_][A-Z0-9_]*)=(.*)$", line.strip())
    if m: env[m.group(1)] = m.group(2).strip("'")
text = open(p).read()
missing = [n for n in re.findall(r"\$\{([A-Z_][A-Z0-9_]*)\}", text) if n not in env and n != "DEEPINFRA_API_KEY"]
sys.exit(1 if missing else 0)
'''


class TestMove(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-move-")
        self.cfg = os.path.join(self.tmp, "openclaw.json")
        self.env = os.path.join(self.tmp, ".env")
        self.conf = {
            "models": {"providers": {"openrouter": {"apiKey": K_OR, "maxTokens": 4096},
                                     "deepinfra": {"apiKey": "${DEEPINFRA_API_KEY}"}}},
            "env": {"vars": {"BRAVE_API_KEY": K_BRAVE}},
            "channels": {"telegram": {"accounts": [{"botToken": K_TG}]}},
            "gateway": {"auth": {"password": PASSWORD}},
            "agents": {"notes": "old note mentions " + K_NOTE + " here"},
        }
        with open(self.cfg, "w") as f:
            json.dump(self.conf, f, indent=2)
        os.chmod(self.cfg, 0o600)
        with open(self.env, "w") as f:
            f.write("EXISTING=1\n")
        os.chmod(self.env, 0o600)
        self.audit = os.path.join(self.tmp, "audit.py")
        with open(self.audit, "w") as f:
            f.write(VALIDATOR.replace("sys.exit(1 if missing else 0)", 'print("unresolved=%d" % len(missing))'))
        self.val = os.path.join(self.tmp, "validate.py")
        with open(self.val, "w") as f:
            f.write(VALIDATOR)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_tool(self, *args, validate=None):
        cmd = [sys.executable, TOOL, "--config", self.cfg, *args]
        if validate:
            cmd += ["--validate-cmd", validate, "--audit-cmd", "%s %s" % (sys.executable, self.audit)]
        return subprocess.run(cmd, capture_output=True, text=True)

    def test_dry_run_names_only_changes_nothing(self):
        before = open(self.cfg).read()
        r = self.run_tool("--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr)
        for v in (K_OR, K_BRAVE, K_TG, K_NOTE, PASSWORD):
            self.assertNotIn(v, r.stdout + r.stderr)
        self.assertIn("moves: 5", r.stdout)
        self.assertIn("${BRAVE_API_KEY}", r.stdout)
        self.assertIn("${CFG_MODELS_PROVIDERS_OPENROUTER_APIKEY}", r.stdout)
        self.assertEqual(open(self.cfg).read(), before)
        self.assertNotIn("maxTokens", r.stdout)
        self.assertNotIn("deepinfra", r.stdout)

    def test_skip_leaves_a_path_in_place(self):
        r = self.run_tool("--dry-run", "--skip", "gateway.auth.password")
        self.assertIn("moves: 4", r.stdout)
        self.assertNotIn("gateway.auth.password", r.stdout)
        r = self.run_tool("--apply", "--skip", "gateway.auth.password", validate="%s %s" % (sys.executable, self.val))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(json.load(open(self.cfg))["gateway"]["auth"]["password"], PASSWORD)

    def test_apply_moves_backs_up_and_validates(self):
        r = self.run_tool("--apply", validate="%s %s" % (sys.executable, self.val))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        for v in (K_OR, K_BRAVE, K_TG, K_NOTE, PASSWORD):
            self.assertNotIn(v, r.stdout + r.stderr)
            self.assertNotIn(v, open(self.cfg).read())
            self.assertIn(v, open(self.env).read())
        c = json.load(open(self.cfg))
        self.assertEqual(c["models"]["providers"]["openrouter"]["apiKey"], "${CFG_MODELS_PROVIDERS_OPENROUTER_APIKEY}")
        self.assertEqual(c["models"]["providers"]["openrouter"]["maxTokens"], 4096)
        self.assertEqual(c["env"]["vars"]["BRAVE_API_KEY"], "${BRAVE_API_KEY}")
        self.assertEqual(c["agents"]["notes"], "old note mentions ${CFG_AGENTS_NOTES} here")
        self.assertEqual(c["models"]["providers"]["deepinfra"]["apiKey"], "${DEEPINFRA_API_KEY}")
        self.assertEqual(stat.S_IMODE(os.stat(self.env).st_mode), 0o600)
        backups = [f for f in os.listdir(self.tmp) if f.startswith("openclaw.json.bak-keeper-")]
        self.assertEqual(len(backups), 1)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.tmp, backups[0])).st_mode), 0o600)
        self.assertIn(K_OR, open(os.path.join(self.tmp, backups[0])).read())
        self.assertTrue(open(self.env).read().startswith("EXISTING=1\n"))
        r2 = self.run_tool("--dry-run")
        self.assertIn("moves: 0", r2.stdout, "a second run must find nothing to move")

    def test_unresolved_growth_puts_everything_back(self):
        cfg_before = open(self.cfg).read()
        broken = os.path.join(self.tmp, "audit-broken.py")
        with open(broken, "w") as f:  # reports one more unresolved reference after the move than before
            f.write("import os,sys\np=os.environ['OPENCLAW_CONFIG_PATH']\nprint('unresolved=%d' % ('${CFG_' in open(p).read()))\n")
        r = subprocess.run([sys.executable, TOOL, "--config", self.cfg, "--apply", "--validate-cmd", "true", "--audit-cmd",
                            "%s %s" % (sys.executable, broken)], capture_output=True, text=True)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertEqual(open(self.cfg).read(), cfg_before)

    def test_failed_validation_puts_everything_back(self):
        cfg_before, env_before = open(self.cfg).read(), open(self.env).read()
        r = self.run_tool("--apply", validate="false")  # the audit stand-in passes; the validate command fails
        self.assertEqual(r.returncode, 4)
        self.assertEqual(open(self.cfg).read(), cfg_before)
        self.assertEqual(open(self.env).read(), env_before)


if __name__ == "__main__":
    unittest.main()
