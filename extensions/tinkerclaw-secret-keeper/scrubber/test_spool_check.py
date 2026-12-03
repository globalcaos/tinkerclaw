"""Turn 19: keeper/spool_check.py on a scratch spool: every redacted handle opens with the keeper key and holds the
value its record names; --sort tells redacted, object, pending and leftover files apart and deletes nothing."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import adopt
from test_adopt import keypair

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(os.path.dirname(HERE), "keeper", "spool_check.py")
AGE = os.environ.get("AGE_BIN") or shutil.which("age") or os.path.expanduser("~/.local/bin/age")
V1, V2, V3 = "FAKE-value-one-0123456789ab", "FAKE-value-two-0123456789ab", "FAKE-value-three-0123456789"


class TestSpoolCheck(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-spoolcheck-")
        self.key, kpub = keypair(self.tmp, "keeper")
        _, rpub = keypair(self.tmp, "recovery")
        rc = os.path.join(self.tmp, "r.txt")
        open(rc, "w").write(kpub + "\n" + rpub + "\n")
        self.spool = os.path.join(self.tmp, "spool")
        self.a = adopt.Adopter(self.spool, rc)
        self.h = [self.a.adopt(v, "d2-anthropic", store="s%d" % i) for i, v in enumerate((V1, V2, V3))]
        self.ledger = os.path.join(self.tmp, "ledger.tsv")
        with open(self.ledger, "w") as f:
            for h in self.h:
                f.write("\t".join(["t", "sessions", "~/x@0", adopt.handle_text(h), "d2-anthropic", "L1", "-", "redacted"]) + "\n")
        self.a.adopt_object("line-" + self.h[0], b"an original line")
        self.leftover = self.a.adopt("FAKE-refused-attempt-0123456", "d2-anthropic", store="other")
        self.a.forget_attempt(self.leftover)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_tool(self, *extra):
        out = os.path.join(self.tmp, "check.json")
        r = subprocess.run([sys.executable, "-I", TOOL, "--spool", self.spool, "--ledger", self.ledger, "--key", self.key,
                            "--age", AGE, "--out", out, *extra], capture_output=True, text=True, timeout=120)
        for v in (V1, V2, V3):
            self.assertNotIn(v, r.stdout + r.stderr)
        return r, json.load(open(out))

    def test_all_good(self):
        r, res = self.run_tool()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual((res["checked"], res["ok"], res["failed"]), (3, 3, 0))

    def test_a_missing_file_and_a_swapped_value_fail(self):
        os.remove(self.a.spool_path(self.h[1]))
        shutil.copy(self.a.spool_path(self.h[0]), self.a.spool_path(self.h[2]))  # opens, but holds another value
        r, res = self.run_tool()
        self.assertEqual(r.returncode, 1)
        self.assertEqual((res["ok"], res["missing"], res["mismatch"]), (1, 1, 1))

    def test_sort_counts_and_lists_leftovers_and_deletes_nothing(self):
        before = sorted(os.listdir(self.spool))
        listing = os.path.join(self.tmp, "left.txt")
        r, res = self.run_tool("--sort", "--list", listing)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        sp = res["spool"]
        self.assertEqual((sp["redacted"]["files"], sp["object"]["files"], sp["leftover"]["files"]), (3, 1, 1))
        self.assertIn(self.leftover + ".age", open(listing).read())
        self.assertEqual(sorted(os.listdir(self.spool)), before)


if __name__ == "__main__":
    unittest.main()
