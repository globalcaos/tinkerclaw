"""Turn 22: the forensic folders are a class of their own (`forensics`), shipped in report mode. The keeper's watch must
know it, accept a scrubber from before it (four classes) and alarm when it is lowered. Real keeper, real scrubber CLI."""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scrubber"))
import heartbeat  # noqa: E402
import keeperconf  # noqa: E402
import scrubberd  # noqa: E402
from test_heartbeat import ALL_ENFORCE, Base  # noqa: E402


class TestForensicsClass(Base):
    def payload(self):
        cfg = keeperconf.load(self.cfgp)
        res = json.load(open(os.path.join(self.tmp, "sstate", "last-pass.json")))
        return scrubberd.heartbeat_payload(cfg, res)

    def test_a_default_config_reports_forensics_in_report_mode(self):
        self.scrub()
        self.assertEqual(self.hb.status()["baseline"]["modes"]["forensics"], "report")

    def test_a_scrubber_from_before_the_class_is_accepted_and_reads_as_off(self):
        self.scrub()
        req = self.payload()
        del req["modes"]["forensics"]
        self.clock.t += 60
        self.hb.rpc(req, os.getuid(), os.getpid())
        self.assertEqual(self.hb.status()["last_status"], req["status"])
        self.assertIn("forensics:report>off", self.alarm("class_lowered")["detail"])

    def test_a_baseline_from_before_the_class_takes_the_new_class_without_an_error(self):
        self.scrub()
        self.hb.s["baseline"]["modes"].pop("forensics")
        self.scrub()
        self.assertEqual(self.hb.status()["baseline"]["modes"]["forensics"], "report")
        self.assertFalse((self.alarm("class_lowered") or {}).get("active"))

    def test_lowering_forensics_raises_class_lowered(self):
        self.write_cfg(classes=dict(ALL_ENFORCE, forensics="enforce"))
        self.scrub()
        self.write_cfg(classes=dict(ALL_ENFORCE, forensics="report"))
        self.scrub()
        self.assertEqual(self.alarm("class_lowered")["detail"], "forensics:enforce>report")
        self.assertTrue(self.alarm("class_lowered")["active"])


if __name__ == "__main__":
    unittest.main()
