"""The starvation test at the live size (turn 16). Opt-in and under the test lock:

    cd extensions/tinkerclaw-secret-keeper/scrubber
    KEEPER_SCALE_TEST=1 flock /tmp/jarvis/keeper-test.lock python3 -m unittest test_scale

201,000 empty files in /tmp/jarvis/lane-s-* (tmpfs; about 150 MB of kernel memory, removed at the end), shaped like the
live tree (scale_tree.py). The scrubber runs real passes with the live budget (max_seconds 45, the defaults) and the
real clocks, in report mode. Once a pass has covered the tree, a FAKE key is appended to the LAST file in walk order,
a log quiet for ten days. The key must reach the ledger within wait_seconds + 120 s of timer time, counting each pass
as its own seconds plus the timer's 60 s gap (keeper-scrubber.timer: OnUnitInactiveSec=60).

Two live costs a tmpfs tree does not have, put back so the test fails for the reason the live scrubber failed:
  - opening a file: 130 us on the live disk (28.2 s of sniffing for 219,178 paths, measured 2026-11-28 23:00) against
    about 15 us on tmpfs. Every call to scrubberd.sniff waits the difference (a sleep: the live cost is I/O wait, not
    CPU). The calibrated cost per open is printed.
  - work early in the walk order: before every pass, four new session transcripts of 125,000 lines each appear in the
    claude projects root (the live pass of 23:12 read 519,579 lines in 16 files); the previous four are deleted, so the
    tree's memory stays flat (about 65 MB of transcript at a time).

It uses only what develop had too (Scrubber, run_pass, the ledger), so the same file runs against develop's scrubber:
there it fails, because every pass starts again at the first root and stops at its deadline before the last one.
Takes about 5 minutes on the Pi at low load (build about 1 minute, a first covering round, then one or two passes).
"""
import fcntl
import json
import os
import sys
import tempfile
import time
import unittest

import keeperconf
import safeout
import scale_tree
import scrubberd

LOCK = "/tmp/jarvis/keeper-test.lock"
KEY = "sk-ant-api03-FAKESCALETESTFAKESCALETESTFAKE001"
TIMER_GAP = 60
WARM_PASSES = 4
AFTER_PASSES = 4  # 4 passes of 45 s + 60 s = 420 s, the bound
LIVE_OPEN_SECONDS = 130e-6
ACTIVE = 4
ACTIVE_LINES = 125000
LINE = ('{"type":"message","seq":%d,"message":{"role":"assistant","content":[{"type":"text","text":'
        '"working on step %d of the plan, nothing secret here"}]}}\n')


def mem_available_mb():
    with open("/proc/meminfo") as f:
        for ln in f:
            if ln.startswith("MemAvailable:"):
                return int(ln.split()[1]) // 1024
    return 0


@unittest.skipUnless(os.environ.get("KEEPER_SCALE_TEST") == "1", "opt-in: KEEPER_SCALE_TEST=1, under the test lock")
class TestScale(unittest.TestCase):
    def setUp(self):
        fd = os.open(LOCK, os.O_RDWR | os.O_CREAT, 0o666)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass  # held, by the flock this test runs under: good
        else:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)
            self.skipTest("run it under the test lock: flock %s python3 -m unittest test_scale" % LOCK)
        os.close(fd)
        if mem_available_mb() < 700:
            self.skipTest("less than 700 MB of RAM available: not now")
        os.makedirs("/tmp/jarvis", exist_ok=True)
        self.orig_sniff = scrubberd.sniff
        self.base = tempfile.mkdtemp(prefix="lane-s-scale-", dir="/tmp/jarvis")
        self.tree = os.path.join(self.base, "tree")
        self.state = os.path.join(self.base, "state")

    def tearDown(self):
        scrubberd.sniff = self.orig_sniff
        scale_tree.remove(self.base)

    def slow_opens(self):
        """Make scrubberd.sniff cost what an open cost on the live disk. -> the measured cost per call, in us."""
        sample = [os.path.join(self.tree, "engram", "artifacts", n) for n in sorted(os.listdir(os.path.join(self.tree, "engram", "artifacts")))[:1000]]
        t = time.perf_counter()
        for q in sample:
            self.orig_sniff(q)
        real = (time.perf_counter() - t) / len(sample)
        t = time.perf_counter()
        for _ in range(500):
            time.sleep(1e-6)
        overhead = (time.perf_counter() - t) / 500
        extra = max(0.0, LIVE_OPEN_SECONDS - real - overhead)
        orig = self.orig_sniff

        def sniff(path):
            time.sleep(extra)
            return orig(path)

        scrubberd.sniff = sniff
        t = time.perf_counter()
        for q in sample:
            scrubberd.sniff(q)
        return round((time.perf_counter() - t) / len(sample) * 1e6)

    def feed_active(self):
        self.fed = getattr(self, "fed", 0) + 1
        for k in range(ACTIVE):
            d = os.path.join(self.tree, ".claude", "projects", "proj-%04d" % k)
            old = os.path.join(d, "active-%03d.jsonl" % (self.fed - 1))
            if os.path.exists(old):
                os.remove(old)
            with open(os.path.join(d, "active-%03d.jsonl" % self.fed), "w") as f:
                f.write("".join(LINE % (i, i) for i in range(ACTIVE_LINES)))

    def pass_(self, cfg):
        self.feed_active()
        return scrubberd.Scrubber(cfg).run_pass()

    def log(self, *a):
        sys.stderr.write("scale: " + " ".join(str(x) for x in a) + "\n")
        sys.stderr.flush()

    def reported(self, cfg):
        sp = safeout.safe_path(scale_tree.target(self.tree))
        if not os.path.exists(cfg["ledger"]):
            return False
        with open(cfg["ledger"]) as f:
            return any(r.split("\t")[2].split("@")[0] == sp and r.split("\t")[4] == "d2-anthropic" for r in f)

    def test_a_key_in_the_last_file_is_reported_within_the_bound(self):
        t0 = time.monotonic()
        n = scale_tree.build(self.tree)
        self.log("built", n, "files in", round(time.monotonic() - t0, 1), "s")
        self.assertGreaterEqual(n, 200000)
        self.log("one open costs", self.slow_opens(), "us (live: 130)")
        p = os.path.join(self.base, "scrubber.json")
        with open(p, "w") as f:  # develop's keys only, budget and waits at their defaults (the live ones)
            json.dump({"recipients": os.path.join(self.base, "no-recipients.txt"), "spool": os.path.join(self.base, "spool"),
                       "state_dir": self.state, "backups_dir": os.path.join(self.base, "backups"),
                       "kill_switch": os.path.join(self.base, "STOP"), "keeper_socket": os.path.join(self.base, "no.sock"),
                       "roots": scale_tree.roots(self.tree), "classes": {c: "report" for c in keeperconf.CLASSES}}, f)
        cfg = keeperconf.load(p)
        self.assertEqual(cfg["max_seconds"], 45)
        self.assertEqual(cfg["wait_seconds"], 300)
        # warm-up: passes until one says the tree is covered (develop never says so: it gets WARM_PASSES)
        for i in range(WARM_PASSES):
            res = self.pass_(cfg)
            self.log("warm pass", i + 1, res["status"], res["seconds"], "s, sweep age", res.get("sweep_age_seconds"))
            if res["status"] == "complete":
                break
        # the key goes into the last file in walk order, a log quiet for ten days
        with open(scale_tree.target(self.tree), "a") as f:
            f.write("2026-11-28T23:59:59 worker Authorization: Bearer %s\n" % KEY)
        timer = 0.0
        for i in range(AFTER_PASSES):
            res = self.pass_(cfg)
            timer += TIMER_GAP + res["seconds"]
            self.log("pass", i + 1, res["status"], res["seconds"], "s, timer time", round(timer), "s, reported", self.reported(cfg))
            if self.reported(cfg):
                break
        self.log("total", round(time.monotonic() - t0), "s of wall time")
        self.assertTrue(self.reported(cfg), "the key in the last file was not reported in %d passes" % AFTER_PASSES)
        self.assertLessEqual(timer, cfg["wait_seconds"] + 120, "reported, but after %d s of timer time" % timer)


if __name__ == "__main__":
    unittest.main()
