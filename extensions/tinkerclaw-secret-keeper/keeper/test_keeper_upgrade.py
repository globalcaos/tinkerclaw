"""2026-11-29: install/keeper-upgrade.py on scratch, against a real keeperd.py run from a scratch /opt copy and restarted
by a stand-in for systemd. A commit the daemon's own check refuses changes nothing; a commit that passes the check but
does not come up is replaced by the previous one by itself; a good commit with --catalogue lands with a backup."""
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import unittest
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import keeperd  # noqa: E402
from test_keeperd import Base  # noqa: E402

TOOL = os.path.join(EXT, "install", "keeper-upgrade.py")
PREV, GOOD, BADCHECK, BADSTART = ("a" * 40, "b" * 40, "c" * 40, "d" * 40)


def read(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class TestKeeperUpgrade(Base):
    def setUp(self):
        super().setUp()
        self.k.stop()
        t = self.tmp
        self.opt, self.repo, self.stage = os.path.join(t, "opt"), os.path.join(t, "commits"), os.path.join(t, "stage")
        os.makedirs(os.path.join(self.opt, "rules"))
        os.makedirs(self.repo)
        self.live_cat = os.path.join(t, "live-catalogue.json")
        shutil.copyfile(self.catalogue, self.live_cat)
        for c in (PREV, GOOD, BADCHECK, BADSTART):  # a "commit" = the extension subtree as the stager leaves it
            d = os.path.join(self.repo, c)
            for sub in ("keeper", "rules"):
                shutil.copytree(os.path.join(EXT, sub), os.path.join(d, sub), ignore=shutil.ignore_patterns("__pycache__", "test_*", "corpus"))
            os.makedirs(os.path.join(d, "scrubber"))
            shutil.copyfile(os.path.join(EXT, "scrubber", "detect.py"), os.path.join(d, "scrubber", "detect.py"))
            shutil.copyfile(self.catalogue, os.path.join(d, "keeper", "catalogue.json"))
            with open(os.path.join(d, "MANIFEST"), "w") as f:
                f.write("commit %s\n" % c)
        cat = json.loads(read(self.catalogue))
        cat["services"]["amazon-device"] = {"host": "localhost:1", "inject": "form", "form_field": "source_token",
                                            "form": {"app_name": ["Audible"]}, "methods": ["POST"], "paths": ["/x"],
                                            "tier": "A", "rate_per_min": 2, "d2_rules": ["d2-amazon-refresh-token"]}
        with open(os.path.join(self.repo, GOOD, "keeper", "catalogue.json"), "w") as f:
            json.dump(cat, f)
        cat["services"]["amazon-device"]["header"] = "X-Two-Places"  # a form service with a header: refused at load
        with open(os.path.join(self.repo, BADCHECK, "keeper", "catalogue.json"), "w") as f:
            json.dump(cat, f)
        kd = os.path.join(self.repo, BADSTART, "keeper", "keeperd.py")  # passes check-config, dies when it serves
        src = read(kd)
        self.assertEqual(src.count("        keeper = self\n"), 1)
        with open(kd, "w") as f:
            f.write(src.replace("        keeper = self\n", "        raise SystemExit('FAKE start failure')\n", 1))
        self.port = free_port()
        self.conf = os.path.join(t, "keeperd.json")
        cfg = {k: v for k, v in self.cfg.items() if k in keeperd.DEFAULTS}
        cfg.update(proxy_port=self.port, door_enabled=False, ssh_enabled=False, catalogue=self.live_cat,
                   rules=os.path.join(self.opt, "rules", "detectors.json"))
        with open(self.conf, "w") as f:
            json.dump(cfg, f)
        self.pidf = os.path.join(t, "pid")
        self.restart = os.path.join(t, "restart.sh")
        with open(self.restart, "w") as f:
            f.write("#!/bin/sh\n[ -f %s ] && kill $(cat %s) 2>/dev/null; sleep 0.5\n"
                    "setsid %s -I %s/keeperd.py --config %s >>%s/k.log 2>&1 < /dev/null & echo $! > %s\n"
                    % (self.pidf, self.pidf, sys.executable, self.opt, self.conf, t, self.pidf))
        self.install = os.path.join(t, "install.sh")  # what keeper-daemon-install.sh does that matters here
        with open(self.install, "w") as f:
            f.write("#!/bin/sh\nset -e\ncp \"$1\"/keeper/*.py \"$1\"/scrubber/detect.py %s/\ncp \"$1\"/rules/detectors.json %s/rules/\n"
                    "cp \"$1\"/MANIFEST %s/MANIFEST\n%s\n" % (self.opt, self.opt, self.opt, self.restart))
        self.stager = os.path.join(t, "stage.sh")
        with open(self.stager, "w") as f:
            f.write("#!/bin/sh\nmkdir -p \"$3\" && cp -r \"$1/$2\" \"$3/$2\"\n")
        for p in (self.restart, self.install, self.stager):
            os.chmod(p, 0o755)
        subprocess.run([self.install, os.path.join(self.repo, PREV)], check=True)
        self.assertTrue(self.answers(), "the scratch keeper started on the previous commit")

    def tearDown(self):
        try:
            os.kill(int(read(self.pidf)), signal.SIGTERM)
        except (OSError, ValueError):
            pass
        super().tearDown()

    def answers(self, wait=15):
        end = time.time() + wait
        while time.time() < end:
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/healthz" % self.port, timeout=2) as r:
                    return r.status == 200
            except OSError:
                time.sleep(0.3)
        return False

    def tool(self, commit, *extra):
        cmd = [sys.executable, "-I", TOOL, commit, *extra, "--repo", self.repo, "--stage-dir", self.stage, "--opt", self.opt,
               "--config", self.conf, "--live-catalogue", self.live_cat, "--stage-cmd", self.stager + " {repo} {commit} {dest}",
               "--check-cmd", "%s -I {code}/keeperd.py check-config --config {file}" % sys.executable,
               "--install-cmd", self.install + " {stage}", "--restart-cmd", self.restart, "--unit-cmd", "", "--wait", "8"]
        return subprocess.run(cmd, capture_output=True, text=True, timeout=180)

    def manifest(self):
        return read(os.path.join(self.opt, "MANIFEST")).split()[1]

    def test_a_commit_the_check_refuses_changes_nothing(self):
        cat, pid = read(self.live_cat), read(self.pidf)
        r = self.tool(BADCHECK, "--catalogue")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("REFUSED by the keeper's own check", r.stdout)
        self.assertIn("amazon-device is malformed", r.stdout)
        self.assertEqual(self.manifest(), PREV)
        self.assertEqual(read(self.live_cat), cat)
        self.assertEqual(read(self.pidf), pid, "not restarted")
        self.assertEqual([f for f in os.listdir(self.tmp) if ".bak-" in f], [])
        self.assertTrue(self.answers(3))

    def test_a_commit_that_does_not_come_up_is_replaced_by_the_previous_one(self):
        cat = read(self.live_cat)
        r = self.tool(BADSTART, "--catalogue")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("RESTORED", r.stdout)
        self.assertEqual(self.manifest(), PREV)
        self.assertEqual(read(self.live_cat), cat, "the catalogue backup is back")
        self.assertTrue(self.answers(3))

    def test_a_good_commit_lands_with_its_catalogue_and_a_backup(self):
        old = read(self.live_cat)
        r = self.tool(GOOD, "--catalogue")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.manifest(), GOOD)
        self.assertIn("amazon-device", json.loads(read(self.live_cat))["services"])
        backups = [f for f in os.listdir(self.tmp) if f.startswith("live-catalogue.json.bak-")]
        self.assertEqual(len(backups), 1)
        self.assertEqual(read(os.path.join(self.tmp, backups[0])), old)
        self.assertTrue(self.answers(3))
        self.assertEqual(self.tool(GOOD).returncode, 0, "the same commit again without --catalogue: nothing to do")

    def test_no_manifest_no_upgrade(self):
        os.remove(os.path.join(self.opt, "MANIFEST"))
        r = self.tool(GOOD)
        self.assertEqual(r.returncode, 2)
        self.assertIn("nothing to fall back to", r.stdout)


if __name__ == "__main__":
    unittest.main()
