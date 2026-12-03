"""Turn 20/21: a redaction in place is signalled to the gateway (rewritten.jsonl), by path only. FAKE keys only."""
import json
import os
import unittest

from test_scrubberd import KEY1, Base, msg


class TestRewriteSignal(Base):
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off"}

    def test_a_redaction_in_place_is_signalled_to_the_gateway_with_the_path_only(self):
        p = self.path("agents", "main", "sessions", "s.jsonl")
        self.write(p, msg("a " + KEY1) + "\n")
        self.scrub()
        sig = os.path.join(self.tmp, "state", "rewritten.jsonl")
        self.assertFalse(os.path.exists(sig), "inside the wait: nothing rewritten yet")
        self.clock.t += 301
        res = self.scrub()
        self.assertNotIn(KEY1, self.read(p))
        lines = [json.loads(x) for x in open(sig).read().splitlines()]
        self.assertEqual([x["path"] for x in lines], [p])
        self.assertNotIn(KEY1, open(sig).read())
        self.assertEqual(res["counts"].get("rewrites_signalled"), 1)
        self.clock.t += 60
        self.scrub()
        self.assertEqual(len(open(sig).read().splitlines()), 1, "a pass that changed nothing adds nothing")


if __name__ == "__main__":
    unittest.main()
