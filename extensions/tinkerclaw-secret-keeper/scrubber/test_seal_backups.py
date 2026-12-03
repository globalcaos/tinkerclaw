"""install/seal-backups.py on scratch (turn 09): classify the plain config copies, ticket them, seal a reviewed list."""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import stat
import tempfile
import unittest

import adopt
from test_adopt import keypair

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("seal_backups", os.path.join(HERE, "..", "install", "seal-backups.py"))
sb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sb)

K_D2 = "sk-ant-api03-FAKESEALFAKESEALFAKESEALFAKESEAL"
K_D3 = "FAKEsealenvvalue0000000"


class SealTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-seal-")
        self.d = os.path.join(self.tmp, "oc")
        os.makedirs(self.d)
        self.keeper_id, kp = keypair(self.tmp, "keeper")
        self.recovery_id, rp = keypair(self.tmp, "recovery")
        self.rcpt = os.path.join(self.tmp, "recipients.txt")
        with open(self.rcpt, "w") as f:
            f.write(kp + "\n" + rp + "\n")
        self.files = {
            "openclaw.json": '{"k": "%s"}\n' % K_D2,  # the live file: never listed, never sealed
            ".env": "X=%s\n" % K_D2,
            "openclaw.json.clobbered.2026-07-30T12-23-53-076Z": '{"apiKey": "%s"}\n' % K_D2,
            ".env.bak-20261009-210148": "SOME_TOKEN=%s\n" % K_D3,
            "openclaw.json.bak-clean": '{"apiKey": "${NAME}"}\n',
            "openclaw.json.last-good": '{"apiKey": "%s"}\n' % K_D2,
            "notes.txt": K_D2 + "\n",  # not a backup name
        }
        for n, body in self.files.items():
            with open(os.path.join(self.d, n), "w") as f:
                f.write(body)
            os.chmod(os.path.join(self.d, n), 0o600)
        os.chmod(os.path.join(self.d, "openclaw.json.last-good"), 0o664)
        os.symlink(os.path.join(self.d, "openclaw.json"), os.path.join(self.d, "openclaw.json.link"))
        self.tickets = os.path.join(self.tmp, "tickets")
        self.listf = os.path.join(self.tmp, "state", "seal-list.txt")
        self.ledger = os.path.join(self.tmp, "state", "sealed.jsonl")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_main(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = sb.main(list(argv))
        return rc, buf.getvalue()

    def classify(self):
        return self.run_main("classify", "--dir", self.d, "--tickets", self.tickets, "--out", self.listf)

    def test_classify_lists_tickets_and_prints_no_value(self):
        rc, out = self.classify()
        self.assertEqual(rc, 0)
        for v in (K_D2, K_D3):
            self.assertNotIn(v, out)
        listed = [os.path.basename(x) for x in open(self.listf).read().split()]
        self.assertEqual(sorted(listed), [".env.bak-20261009-210148", "openclaw.json.clobbered.2026-07-30T12-23-53-076Z",
                                          "openclaw.json.last-good"])
        self.assertIn("openclaw.json.bak-clean | ", out)
        self.assertIn("config copy, no key found", out)
        self.assertNotIn("| ~/" + "openclaw.json |", out)
        self.assertIn("1 readable by group or others", out)
        self.assertIn("2 hold a provider-format key (D2), 1 only D3 suspects", out)
        self.assertIn("L2 suspect copy (D3 only)", out)
        self.assertIn("seal --list", out)
        tickets = [json.load(open(os.path.join(self.tickets, n))) for n in os.listdir(self.tickets)]
        self.assertEqual(len(tickets), 3)
        self.assertTrue(all(t["class"] == "L2" and t["rule"] == "credential-copy" for t in tickets))
        for t in tickets:
            self.assertNotIn(K_D2, json.dumps(t))
        self.assertEqual(self.classify()[0], 0)
        self.assertEqual(len(os.listdir(self.tickets)), 3, "a second classify reuses the tickets")

    def test_seal_dry_run_then_yes(self):
        self.classify()
        before = sorted(os.listdir(self.d))
        rc, out = self.run_main("seal", "--list", self.listf, "--recipients", self.rcpt, "--ledger", self.ledger)
        self.assertEqual(rc, 0)
        self.assertIn("dry run", out)
        self.assertEqual(sorted(os.listdir(self.d)), before, "a dry run changes nothing")
        rc, out = self.run_main("seal", "--list", self.listf, "--recipients", self.rcpt, "--ledger", self.ledger, "--yes")
        self.assertEqual(rc, 0, out)
        for n in (".env.bak-20261009-210148", "openclaw.json.clobbered.2026-07-30T12-23-53-076Z", "openclaw.json.last-good"):
            self.assertFalse(os.path.exists(os.path.join(self.d, n)))
            sealed = os.path.join(self.d, n + ".age")
            self.assertEqual(stat.S_IMODE(os.stat(sealed).st_mode), 0o600)
            self.assertEqual(adopt.decrypt(sealed, self.recovery_id).decode(), self.files[n], "the recovery key opens it")
        self.assertEqual(open(os.path.join(self.d, "openclaw.json")).read(), self.files["openclaw.json"])
        self.assertTrue(os.path.exists(os.path.join(self.d, "notes.txt")))
        ledger = open(self.ledger).read()
        self.assertEqual(len(ledger.splitlines()), 3)
        self.assertNotIn(K_D2, ledger)

    def test_seal_refuses_live_files_symlinks_and_other_names(self):
        for n in ("openclaw.json", ".env", "openclaw.json.link", "notes.txt"):
            rc, out = self.run_main("seal", os.path.join(self.d, n), "--recipients", self.rcpt, "--ledger", self.ledger, "--yes")
            self.assertEqual(rc, 1, n)
            self.assertIn("SKIP", out)
        self.assertEqual(open(os.path.join(self.d, ".env")).read(), self.files[".env"])
        self.assertFalse(any(n.endswith(".age") for n in os.listdir(self.d)))

    def test_seal_refuses_a_single_recipient(self):
        one = os.path.join(self.tmp, "one.txt")
        with open(one, "w") as f:
            f.write(open(self.rcpt).read().split("\n")[0] + "\n")
        p = os.path.join(self.d, "openclaw.json.last-good")
        rc, out = self.run_main("seal", p, "--recipients", one, "--ledger", self.ledger, "--yes")
        self.assertEqual(rc, 1)
        self.assertIn("FAILED", out)
        self.assertTrue(os.path.exists(p), "the plain copy stays when sealing fails")


if __name__ == "__main__":
    unittest.main()
