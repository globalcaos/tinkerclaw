"""Turn 19: the 2026-11-29 outage (6 h 8 min). Two keys the code read with cfg.get were refused by the validator at
start, and the unit crash-looped. These tests find such a mismatch by themselves, and pin check-config."""
import glob
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import keeperd  # noqa: E402

READ = re.compile(r"""\bcfg(?:\.get\(|\[)\s*["']([a-z_]+)["']""")


def keys_read():
    out = {}
    for p in glob.glob(os.path.join(HERE, "*.py")):
        if os.path.basename(p).startswith("test_"):
            continue
        for k in READ.findall(open(p, encoding="utf-8").read()):
            out.setdefault(k, os.path.basename(p))
    return out


class TestConfigKeys(unittest.TestCase):
    def test_every_key_the_code_reads_is_accepted(self):
        missing = {k: f for k, f in keys_read().items() if k not in keeperd.DEFAULTS}
        self.assertEqual(missing, {}, "read with cfg.get/cfg[...] but refused at start: add it to keeperd.DEFAULTS")

    def test_the_scan_sees_the_keys(self):
        self.assertIn("vault_new_mb_per_day", keys_read())
        self.assertIn("probe_min_seconds", keys_read())

    def test_types_are_checked(self):
        for bad in ({"proxy_port": "18921"}, {"door_enabled": 1}, {"vault_new_mb_per_day": -1}, {"nosuch": 1},
                    {"allowed_uids": 1000}, {"proxy_port": True}):
            with self.assertRaises(keeperd.ConfigError, msg=bad):
                keeperd.check_config_values(bad)
        keeperd.check_config_values({"vault_new_mb_per_day": 128, "cafile": None, "socket_group": "x", "_note": "n"})

    def test_check_config_command(self):
        d = tempfile.mkdtemp(prefix="keeper-cc-")
        p = os.path.join(d, "k.json")
        with open(p, "w") as f:
            json.dump({"confirm_max_per_day": 1000}, f)
        r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "keeperd.py"), "check-config", "--config", p],
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("unknown config keys: confirm_max_per_day", r.stdout)
        os.remove(p)
        os.rmdir(d)


if __name__ == "__main__":
    unittest.main()
