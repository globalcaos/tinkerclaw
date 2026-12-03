"""Turn 19: keeper-config.py on scratch, against a real keeperd.py process restarted by a stand-in for systemd.
A refused key and a value that makes the start fail must both leave the old file and a running keeper."""
import json
import os
import signal
import socket
import subprocess
import sys
import time
import unittest
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import keeperd  # noqa: E402
from test_keeperd import Base  # noqa: E402


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class TestKeeperConfig(Base):
    def setUp(self):
        super().setUp()
        self.k.stop()
        self.port = free_port()
        self.conf = os.path.join(self.tmp, "keeperd.json")
        cfg = {k: v for k, v in self.cfg.items() if k in keeperd.DEFAULTS}
        cfg.update(proxy_port=self.port, door_enabled=False, ssh_enabled=False)
        with open(self.conf, "w") as f:
            json.dump(cfg, f)
        self.pidf = os.path.join(self.tmp, "pid")
        self.restart = os.path.join(self.tmp, "restart.sh")
        with open(self.restart, "w") as f:
            f.write("#!/bin/sh\n[ -f %s ] && kill $(cat %s) 2>/dev/null; sleep 0.5\n"
                    "setsid %s -I %s --config %s >>%s/k.log 2>&1 < /dev/null & echo $! > %s\n"
                    % (self.pidf, self.pidf, sys.executable, os.path.join(HERE, "keeperd.py"), self.conf, self.tmp, self.pidf))
        os.chmod(self.restart, 0o755)
        subprocess.run([self.restart], check=True)
        self.assertTrue(self.up_at(self.port), "the scratch keeper started")

    def tearDown(self):
        try:
            os.kill(int(open(self.pidf).read()), signal.SIGTERM)
        except (OSError, ValueError):
            pass
        super().tearDown()

    def up_at(self, port, wait=15):
        end = time.time() + wait
        while time.time() < end:
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/healthz" % port, timeout=2) as r:
                    return r.status == 200
            except OSError:
                time.sleep(0.3)
        return False

    def tool(self, *args):
        cmd = [sys.executable, "-I", os.path.join(HERE, "keeper-config.py"), *args, "--config", self.conf,
               "--check-cmd", "%s -I %s check-config --config {file}" % (sys.executable, os.path.join(HERE, "keeperd.py")),
               "--restart-cmd", self.restart, "--unit-cmd", "", "--wait", "8"]
        return subprocess.run(cmd, capture_output=True, text=True, timeout=120)

    def test_a_refused_key_changes_nothing_and_does_not_restart(self):
        before, pid = open(self.conf).read(), open(self.pidf).read()
        r = self.tool("set", "confirm_max_per_day", "1000")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("unknown config keys: confirm_max_per_day", r.stdout)
        self.assertEqual(open(self.conf).read(), before)
        self.assertEqual(open(self.pidf).read(), pid, "not restarted")
        self.assertTrue(self.up_at(self.port, 3))
        self.assertEqual([f for f in os.listdir(self.tmp) if ".new-" in f], [])

    def test_a_value_that_kills_the_start_is_put_back_by_itself(self):
        busy = socket.socket()
        busy.bind(("127.0.0.1", 0))
        busy.listen(1)
        self.addCleanup(busy.close)
        before = open(self.conf).read()
        r = self.tool("set", "proxy_port", str(busy.getsockname()[1]))  # passes the check, fails at bind
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("RESTORED", r.stdout)
        self.assertEqual(json.loads(open(self.conf).read()), json.loads(before))
        self.assertTrue(self.up_at(self.port, 5), "the keeper runs again on the old config")

    def test_a_good_change_is_applied_and_healthy(self):
        r = self.tool("set", "vault_new_mb_per_day", "128")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(json.load(open(self.conf))["vault_new_mb_per_day"], 128)
        self.assertTrue([f for f in os.listdir(self.tmp) if ".bak-" in f], "a backup is kept")
        r = self.tool("unset", "vault_new_mb_per_day")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn("vault_new_mb_per_day", json.load(open(self.conf)))


if __name__ == "__main__":
    unittest.main()
