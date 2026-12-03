"""Turn 12: switch-consumer.py gemini, on scratch (the scratch config and fake proxy of scrubber/test_switch_consumer.py)."""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scrubber"))
from test_switch_consumer import TOKEN, TestSwitch  # noqa: E402


class TestSwitchGemini(TestSwitch):
    def test_dry_run_says_it_creates_the_provider_and_lists_every_field(self):
        r = self.run_tool("gemini", "--dry-run")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('absent: --apply creates it with {"api": "google-generative-ai", "models": []}', r.stdout)
        for field in ("models.providers.google.baseUrl", "models.providers.google.request.allowPrivateNetwork",
                      "models.providers.google.request.headers.X-Keeper-Client", "models.providers.google.headers.X-Keeper-Client"):
            self.assertIn(field, r.stdout)
        self.no_value_in(r.stdout + r.stderr)

    def test_apply_creates_the_provider_and_rollback_removes_it(self):
        before = self.conf()
        self.assertNotIn("google", before["models"]["providers"])
        r = self.run_tool("gemini", "--apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.no_value_in(r.stdout + r.stderr)
        g = self.conf()["models"]["providers"]["google"]
        self.assertEqual(g, {"api": "google-generative-ai", "models": [], "baseUrl": self.proxy.url + "/gemini/v1beta",
                             "apiKey": "keeper-proxy", "headers": {"X-Keeper-Client": "${KEEPER_CLIENT_TOKEN}"},
                             "request": {"allowPrivateNetwork": True, "headers": {"X-Keeper-Client": "${KEEPER_CLIENT_TOKEN}"}}})
        self.assertEqual(self.proxy.seen[-1][:2], ("/gemini/v1beta/models?pageSize=1", TOKEN), "the live check, client token only")
        self.assertEqual(self.run_tool("gemini", "--apply").returncode, 0, "a re-apply keeps the 'created' record")
        r = self.run_tool("gemini", "--rollback")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertEqual(self.conf(), before)

    def test_retire_is_refused_with_the_reason(self):
        self.assertEqual(self.run_tool("gemini", "--apply").returncode, 0)
        env_before = self.envtext()
        r = self.run_tool("gemini", "--retire", "--force")
        self.assertEqual(r.returncode, 3)
        self.assertIn("Live API", r.stdout)
        self.assertIn("gemini-image.py", r.stdout)
        self.assertEqual(self.envtext(), env_before)


# run only this class from this file (the parent's tests run in scrubber/)
def load_tests(loader, tests, pattern):
    return loader.loadTestsFromTestCase(TestSwitchGemini)


if __name__ == "__main__":
    unittest.main()
