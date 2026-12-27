"""2026-12-24 (forensic-dumps-fill-disk): the gateway packs forensic dumps with zstd (`.json.zst`). A packed dump stays
class `forensics` and follows that switch (enforce live), not `archives` (report live): the scrubber unpacks it, redacts,
packs it again and swaps it in one rename. FAKE keys only."""
import json
import os
import subprocess
import unittest

import keeperconf
import scrubberd
from test_scrubberd import KEY1, Base


def packed_doc(path, key):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    doc = json.dumps({"meta": {"sessionKey": "x"}, "messages": [{"role": "user", "text": "code " + key}]})
    with open(path, "wb") as f:
        f.write(subprocess.run(["zstd", "-3", "-cq"], input=doc.encode(), stdout=subprocess.PIPE, check=True).stdout)


def unpack(path):
    return subprocess.run(["zstd", "-dcq", "--", path], stdout=subprocess.PIPE, check=True).stdout.decode()


class TestPackedForensics(Base):
    # archives OFF on purpose: a packed dump must not depend on that switch
    classes = {"transcripts": "enforce", "logs": "enforce", "databases": "off", "archives": "off", "forensics": "enforce"}

    def test_a_packed_dump_is_forensics_other_zstd_is_left_alone(self):
        h = keeperconf.HOME
        self.assertEqual(scrubberd.store_class(h + "/.openclaw/forensic-dumps/x.json.zst", "zst"), "forensics")
        self.assertEqual(scrubberd.store_class(h + "/.openclaw/forensic-sessions/x.json.zst", "zst"), "forensics")
        self.assertIsNone(scrubberd.store_class(h + "/.openclaw/backups/x.tar.zst", "zst"))
        p = self.path("forensic-dumps", "a.json.zst")
        packed_doc(p, "nothing")
        self.assertEqual(scrubberd.sniff(p), "zst")

    def test_enforce_redacts_inside_and_keeps_it_packed(self):
        p = self.path("forensic-dumps", "2026-12-24T000000000Z_s_p_m.json.zst")
        packed_doc(p, KEY1)
        self.scrub()
        self.clock.t += 301
        self.scrub()
        with open(p, "rb") as f:
            self.assertEqual(f.read(4), scrubberd.ZSTD_MAGIC, "still a zstd file")
        text = unpack(p)
        self.assertNotIn(KEY1, text)
        self.assertEqual(json.loads(text)["meta"]["sessionKey"], "x", "still the same JSON document")
        self.assertFalse(os.path.exists(p + ".keeper-tmp"))

    def test_report_mode_counts_and_never_writes(self):
        cfg = self.cfg(classes=dict(self.classes, forensics="report"))
        p = self.path("forensic-dumps", "b.json.zst")
        packed_doc(p, KEY1)
        before = open(p, "rb").read()
        self.scrub(cfg)
        self.clock.t += 301
        self.scrub(cfg)
        self.assertEqual(open(p, "rb").read(), before)
        self.assertTrue(any(r.endswith("\twould_redact") for r in self.ledger()))

    def test_a_clean_packed_dump_is_not_rewritten(self):
        p = self.path("forensic-dumps", "c.json.zst")
        packed_doc(p, "nothing secret here")
        before = open(p, "rb").read()
        self.scrub()
        self.clock.t += 301
        self.scrub()
        self.assertEqual(open(p, "rb").read(), before)

    def test_a_broken_packed_file_raises_and_is_left_as_it_is(self):
        p = self.path("forensic-dumps", "d.json.zst")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(scrubberd.ZSTD_MAGIC + b"not really zstd")
        before = open(p, "rb").read()
        self.scrub()
        self.clock.t += 301
        self.scrub()
        self.assertEqual(open(p, "rb").read(), before)


if __name__ == "__main__":
    unittest.main()
