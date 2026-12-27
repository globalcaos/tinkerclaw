"""Tests for forensic-pack-dumps.py (2026-12-24). Temp folders only."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("fpack", os.path.join(HERE, "forensic-pack-dumps.py"))
fpack = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fpack)


def sha(b):
    return hashlib.sha256(b).hexdigest()


class TestPacker(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="fpack-")
        self.src = os.path.join(self.tmp, "src")
        self.dest = os.path.join(self.tmp, "dest")
        os.makedirs(self.src)
        self.old = time.time() - 3600
        self.files = {}
        for i in range(5):
            name = "2026-12-0%dT000000000Z_s_p_m.json" % (i + 1)
            body = json.dumps({"i": i, "text": "é漢 " * (i * 4000 + 1)}).encode()
            p = os.path.join(self.src, name)
            with open(p, "wb") as f:
                f.write(body)
            os.chmod(p, 0o640)
            os.utime(p, (self.old + i, self.old + i))
            self.files[name] = body

    def tearDown(self):
        subprocess.run(["rm", "-rf", self.tmp], check=False)

    def run_main(self, *argv):
        buf, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(err):
            rc = fpack.main(list(argv) + ["--json"])
        out = buf.getvalue().strip().splitlines()
        return rc, (json.loads(out[-1]) if out and out[-1].startswith("{") else None), err.getvalue()

    def unpack(self, p):
        return subprocess.run(["zstd", "-dcq", "--", p], stdout=subprocess.PIPE, check=True).stdout

    def test_copy_mode_packs_verified_keeps_time_mode_and_never_touches_originals(self):
        before = {n: (os.stat(os.path.join(self.src, n)).st_mtime_ns, sha(b)) for n, b in self.files.items()}
        rc, s, err = self.run_main("--src", self.src, "--dest", self.dest)
        self.assertEqual(rc, 0, err)
        self.assertEqual(s["packed"], 5)
        self.assertEqual(s["removed"], 0)
        for n, body in self.files.items():
            src_p = os.path.join(self.src, n)
            self.assertEqual((os.stat(src_p).st_mtime_ns, sha(open(src_p, "rb").read())), before[n])
            out = os.path.join(self.dest, n + ".zst")
            self.assertEqual(self.unpack(out), body)
            st_o, st_s = os.stat(out), os.stat(src_p)
            self.assertEqual(st_o.st_mtime_ns, st_s.st_mtime_ns)
            self.assertEqual(st_o.st_mode & 0o7777, 0o640)
        self.assertEqual([f for f in os.listdir(self.dest) if f.endswith(".partial")], [])

    def test_a_rerun_resumes_and_redoes_a_broken_copy(self):
        self.run_main("--src", self.src, "--dest", self.dest, "--limit", "2")
        broken = os.path.join(self.dest, sorted(self.files)[1] + ".zst")
        with open(broken, "wb") as f:
            f.write(b"\x28\xb5\x2f\xfdjunk")
        rc, s, err = self.run_main("--src", self.src, "--dest", self.dest)
        self.assertEqual(rc, 0, err)
        self.assertEqual(s["resumed"], 1)
        self.assertEqual(s["packed"], 4)
        self.assertEqual(self.unpack(broken), self.files[sorted(self.files)[1]])

    def test_a_mismatch_stops_the_run_and_removes_nothing(self):
        real = fpack.unpacked_sha256
        fpack.unpacked_sha256 = lambda p: "0" * 64
        try:
            rc, s, err = self.run_main("--src", self.src, "--replace")
        finally:
            fpack.unpacked_sha256 = real
        self.assertEqual(rc, 3)
        self.assertIn("STOP", err)
        self.assertEqual(s["packed"], 0)
        self.assertEqual(sorted(n for n in os.listdir(self.src) if n.endswith(".json")), sorted(self.files))

    def test_recent_files_are_skipped(self):
        newest = os.path.join(self.src, sorted(self.files)[-1])
        os.utime(newest, None)
        rc, s, err = self.run_main("--src", self.src, "--dest", self.dest)
        self.assertEqual(s["skipped_recent"], 1)
        self.assertFalse(os.path.exists(os.path.join(self.dest, os.path.basename(newest) + ".zst")))

    def test_open_files_are_skipped(self):
        p = os.path.join(self.src, sorted(self.files)[0])
        with open(p, "rb"):
            rc, s, err = self.run_main("--src", self.src, "--dest", self.dest)
        self.assertEqual(s["skipped_open"], 1)

    def test_modes_refuse_ambiguous_targets(self):
        self.assertEqual(self.run_main("--src", self.src)[0], 2)
        self.assertEqual(self.run_main("--src", self.src, "--dest", self.dest, "--replace")[0], 2)

    def test_replace_on_a_copy_folder_swaps_each_file_after_the_check(self):
        rc, s, err = self.run_main("--src", self.src, "--replace")
        self.assertEqual(rc, 0, err)
        self.assertEqual(s["removed"], 5)
        self.assertEqual(sorted(os.listdir(self.src)), sorted(n + ".zst" for n in self.files))
        for n, body in self.files.items():
            self.assertEqual(self.unpack(os.path.join(self.src, n + ".zst")), body)


if __name__ == "__main__":
    unittest.main()
