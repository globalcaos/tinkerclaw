"""Turn 28: a child killed for the memory limit of install/keeper-plumber.service must not take the whole night with it.

plumber.py runs the scrubber's pass in a forked child. With systemd's default OOMPolicy=stop, an OOM kill of that child
stops the whole unit, parent included. This runs a stand-in parent and child (no keeper code, no keys) in a transient
user unit with the [Service] settings of the real unit file and a small MemoryMax. Only scratch unit names
(keeper-t28-oomtest-*); needs a user systemd (systemd-run --user), skipped where there is none.
"""
import json
import os
import secrets
import shutil
import signal
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
UNIT = os.path.join(HERE, "..", "install", "keeper-plumber.service")
TAKEN = ("Type", "OOMPolicy", "OOMScoreAdjust")  # what decides the outcome of an OOM kill; the limit is the test's own

# The child stops by itself at 384 MiB, so a limit that is not enforced cannot eat the machine. The pause is the rest
# of the night: a unit that systemd is stopping gets its SIGTERM there, before the marker.
PARENT = """
import json, os, sys, time
pid = os.fork()
if pid == 0:
    held = []
    for _ in range(48):
        held.append(b"x" * (8 * 1048576))
    os._exit(0)
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
time.sleep(5)
with open(sys.argv[1], "w") as f:
    json.dump({"child": code}, f)
"""


def service_settings(path):
    """-> {name: value} of the [Service] section; the last assignment of a name wins, as in systemd."""
    out, section = {}, None
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line.startswith("["):
                section = line
            elif section == "[Service]" and "=" in line and not line.startswith(("#", ";")):
                name, value = line.split("=", 1)
                out[name.strip()] = value.strip()
    return out


def user_systemd():
    if not shutil.which("systemd-run"):
        return False
    try:
        return subprocess.run(["systemd-run", "--user", "--wait", "--collect", "--quiet", "true"],
                              capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


@unittest.skipUnless(user_systemd(), "systemd-run --user cannot run here")
class TestPlumberUnitOom(unittest.TestCase):
    def test_killed_child_does_not_stop_the_unit(self):
        work = tempfile.mkdtemp(prefix="keeper-oom-")
        self.addCleanup(shutil.rmtree, work, True)
        marker = os.path.join(work, "marker.json")
        name = "keeper-t28-oomtest-%d-%s" % (os.getpid(), secrets.token_hex(4))
        # no effect after a normal run (--collect); stops the scratch unit if the wait below timed out
        self.addCleanup(subprocess.run, ["systemctl", "--user", "stop", name + ".service"], capture_output=True)

        unit = service_settings(UNIT)
        props = ["%s=%s" % (k, unit[k]) for k in TAKEN if k in unit]
        props += ["MemoryMax=96M", "MemorySwapMax=0", "TimeoutStartSec=60"]
        cmd = ["systemd-run", "--user", "--wait", "--collect", "--unit=" + name]
        for p in props:
            cmd += ["-p", p]
        p = subprocess.run(cmd + ["/usr/bin/python3", "-I", "-c", PARENT, marker],
                           capture_output=True, text=True, timeout=120)
        said = "properties %s\n%s%s" % (props, p.stdout, p.stderr)

        self.assertTrue(os.path.exists(marker), "the parent was stopped before it could finish: " + said)
        with open(marker) as f:
            self.assertEqual(json.load(f)["child"], -signal.SIGKILL, "the child was not killed at the limit: " + said)
        self.assertEqual(p.returncode, 0, "the unit did not succeed: " + said)


if __name__ == "__main__":
    unittest.main()
