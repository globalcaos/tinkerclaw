"""Tests for adopt.py in a temp folder with generated age keys. The values are invented and carry FAKE."""
import contextlib
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

import adopt
import safeout

AGE_KEYGEN = os.environ.get("AGE_KEYGEN_BIN") or shutil.which("age-keygen") or os.path.expanduser("~/.local/bin/age-keygen")
FAKE_LONG = "sk-ant-api03-FAKEADOPTFAKEADOPTFAKEADOPT"  # 40 characters
FAKE_SHORT = "FAKEshort99"  # 11 characters


def keypair(tmp, name):
    ident = os.path.join(tmp, name + ".key")
    p = subprocess.run([AGE_KEYGEN, "-o", ident], capture_output=True, text=True, check=True)
    pub = re.search(r"(age1[0-9a-z]{58})", p.stderr).group(1)
    return ident, pub


class AdoptTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-adopt-")
        self.keeper_id, keeper_pub = keypair(self.tmp, "keeper")
        self.recovery_id, recovery_pub = keypair(self.tmp, "recovery")
        self.third_id, _ = keypair(self.tmp, "third")
        self.recipients = os.path.join(self.tmp, "recipients.txt")
        with open(self.recipients, "w") as f:
            f.write("# keeper\n%s\n# recovery\n%s\n" % (keeper_pub, recovery_pub))
        self.spool = os.path.join(self.tmp, "spool")
        self.a = adopt.Adopter(self.spool, self.recipients, identity=self.keeper_id)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def records(self):
        with open(os.path.join(self.spool, "records.jsonl")) as f:
            return [json.loads(line) for line in f]

    def test_the_handle_and_the_spool_file(self):
        hid = self.a.adopt(FAKE_LONG, "d2-anthropic", "sessions")
        self.assertRegex(hid, r"^[a-z2-7]{8}$")
        self.assertEqual(adopt.handle_text(hid), "[[SECRET:%s]]" % hid)
        self.assertEqual(len(adopt.handle_text(hid)), adopt.HANDLE_LEN)
        path = self.a.spool_path(hid)
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        self.assertTrue(open(path, "rb").read().startswith(b"age-encryption.org/v1"))
        self.assertEqual([f for f in os.listdir(self.spool) if f.endswith(".tmp")], [])

    def test_both_recipients_can_open_it_and_a_third_key_cannot(self):
        hid = self.a.adopt(FAKE_LONG, "d2-anthropic")
        path = self.a.spool_path(hid)
        self.assertEqual(adopt.decrypt(path, self.keeper_id), FAKE_LONG.encode())
        self.assertEqual(adopt.decrypt(path, self.recovery_id), FAKE_LONG.encode())
        with self.assertRaises(adopt.AdoptError):
            adopt.decrypt(path, self.third_id)

    def test_the_value_is_on_no_disk_file_in_clear_and_in_no_output(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.a.adopt(FAKE_LONG, "d2-anthropic", "sessions")
            self.a.adopt(FAKE_SHORT, "d3-en-password-colon")
        self.assertEqual(out.getvalue() + err.getvalue(), "")
        for dirpath, _, files in os.walk(self.tmp):
            for n in files:
                if n.endswith(".key"):
                    continue  # the test's own private keys
                data = open(os.path.join(dirpath, n), "rb").read()
                self.assertNotIn(FAKE_LONG.encode(), data, n)
                self.assertNotIn(FAKE_SHORT.encode(), data, n)
                self.assertNotIn(b"FAKEADOPT", data, n)

    def test_the_record_has_the_appendix_c_fields_and_no_value(self):
        self.a.adopt(FAKE_LONG, "d2-github-token", "sessions")
        rec = self.records()[0]
        for k in ("handle", "tier_guess", "service_guess", "first_seen", "sightings", "reached_provider", "reached_git", "reached_whatsapp", "exposed_to_jarvis", "status", "needs_rotation"):
            self.assertIn(k, rec)
        self.assertEqual((rec["tier_guess"], rec["service_guess"], rec["status"], rec["sightings"]), ("B", "github-token", "new", 1))
        self.assertEqual(rec["digest"], safeout.value_digest(FAKE_LONG))
        self.assertNotIn("FAKE", json.dumps(rec))

    def test_a_short_value_gets_no_digest_and_is_marked_for_hash_fill(self):
        self.a.adopt(FAKE_SHORT, "d3-en-password-colon")
        rec = self.records()[0]
        self.assertIsNone(rec["digest"])
        self.assertEqual(rec["length_class"], "hashes")
        self.assertEqual(rec["tier_guess"], "?")

    def test_every_adoption_gets_a_fresh_handle_and_a_fresh_cipher_text(self):
        h1 = self.a.adopt(FAKE_LONG, "d2-anthropic")
        self.a.forget_attempt(h1)  # turn 19: what a confirmed (or fallback-checked) adoption does
        h2 = self.a.adopt(FAKE_LONG, "d2-anthropic")
        self.assertNotEqual(h1, h2)
        self.assertNotEqual(open(self.a.spool_path(h1), "rb").read(), open(self.a.spool_path(h2), "rb").read())

    def test_a_retry_of_an_unconfirmed_attempt_reuses_its_spool_file(self):
        """Turn 19: 30,921 spool files for 15,287 handles on 2026-11-29, one new file per refused retry."""
        before = len(os.listdir(self.spool))
        h1 = self.a.adopt(FAKE_LONG, "d2-anthropic", store="sessions")
        h2 = self.a.adopt(FAKE_LONG, "d2-anthropic", store="sessions")
        self.assertEqual(h1, h2)
        self.assertEqual(len([f for f in os.listdir(self.spool) if f.endswith(".age")]),
                         len([f for f in os.listdir(self.spool)[:before] if f.endswith(".age")]) + 1)
        self.assertEqual(self.a.counts.get("attempt_reused"), 1)
        h3 = self.a.adopt(FAKE_LONG, "d2-anthropic", store="other")
        self.assertNotEqual(h1, h3, "another store: its own handle")

    def test_fewer_than_two_recipients_or_a_malformed_one_is_refused(self):
        one = os.path.join(self.tmp, "one.txt")
        open(one, "w").write(open(self.recipients).read().splitlines()[1] + "\n")
        with self.assertRaises(adopt.AdoptError):
            adopt.Adopter(self.spool, one)
        bad = os.path.join(self.tmp, "bad.txt")
        open(bad, "w").write("age1notakey\nage1alsonotakey\n")
        with self.assertRaises(adopt.AdoptError):
            adopt.Adopter(self.spool, bad)

    def test_verify_opens_the_spool_and_compares_the_value(self):
        hid = self.a.adopt(FAKE_LONG, "d2-anthropic")
        self.assertTrue(self.a.verify(hid, FAKE_LONG))
        self.assertFalse(self.a.verify(hid, FAKE_LONG + "x"))
        self.assertFalse(self.a.verify("zzzzzzzz", FAKE_LONG))
        weak = adopt.Adopter(self.spool, self.recipients)  # no identity: structure only
        self.assertTrue(weak.verify(hid, FAKE_LONG))
        with open(self.a.spool_path(hid), "r+b") as f:
            f.write(b"X")  # break the header
        self.assertFalse(weak.verify(hid, FAKE_LONG))
        self.assertFalse(adopt.structural_ok(self.a.spool_path(hid), weak.recipients))

    def test_the_record_writer_refuses_what_is_not_on_its_whitelist(self):
        path = os.path.join(self.tmp, "r.jsonl")
        with self.assertRaises(safeout.Unsafe):
            adopt.write_record(path, value=FAKE_LONG)
        with self.assertRaises(safeout.Unsafe):
            adopt.write_record(path, kind="adoption", location="x@1#" + FAKE_LONG)
        with self.assertRaises(safeout.Unsafe):
            adopt.write_record(path, kind="adoption", status="whatever")

    def test_an_age_failure_does_not_carry_the_value(self):
        with self.assertRaises(adopt.AdoptError) as cm:
            adopt.encrypt(FAKE_LONG.encode(), ["age1" + "q" * 58])
        self.assertNotIn("FAKE", str(cm.exception))


if __name__ == "__main__":
    unittest.main()
