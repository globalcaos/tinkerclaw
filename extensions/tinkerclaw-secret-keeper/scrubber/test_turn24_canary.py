"""Turn 24: a canary in a count-only store (its class reports, or a database not on databases_enforce) is never removed,
by design. Past its deadline it read `missed`, and the 2026-11-30 soak ended red on five canaries the scrubber had
reported at 02:36 and 02:41. With a ledger row at its place it reads `reported`. Real scrubber passes write the rows."""
import os
import unittest

import canary
from test_scrubberd import Base


class TestCountOnlyCanary(Base):
    classes = {"transcripts": "enforce", "logs": "enforce", "databases": "report", "archives": "report", "forensics": "report"}

    def paths(self):
        s = self.stores
        return {"jsonl": os.path.join(s, "agents/main/sessions/keeper-canary/keeper-canary-t.jsonl"),
                "whole": os.path.join(s, "agents/main/sessions/keeper-canary/keeper-canary-t-whole.jsonl"),
                "log": os.path.join(s, "logs/keeper-canary-t.log"), "sqlite": os.path.join(s, "data/keeper-canary.sqlite"),
                "gz": os.path.join(s, "logs/keeper-canary-t.log.gz")}

    def run_to_the_deadline(self, cfg):
        canary.save_registry(cfg, {"canaries": canary.plant(self.paths(), self.clock(), deadline_hours=72)})
        for _ in range(4):
            self.scrub(cfg)
            self.clock.t += 301
        reg = canary.load_registry(cfg)
        for e in reg["canaries"]:
            e["deadline"] = 0  # the deadline has passed
        canary.save_registry(cfg, reg)
        return canary.check(cfg)

    def test_a_reported_canary_in_a_count_only_store_is_reported_not_missed(self):
        cfg = self.cfg()
        res = self.run_to_the_deadline(cfg)
        states = {}
        for r in res["canaries"]:
            kind = "db" if ".sqlite" in r["location"] else "gz" if ".gz" in r["location"] else "line"
            states.setdefault(kind, set()).add(r["state"])
        self.assertEqual(res["missed"], [], states)
        self.assertEqual(states["db"], {"reported"})
        self.assertEqual(states["gz"], {"reported"})
        self.assertEqual(states["line"], {"found"}, "enforced classes still remove theirs")

    def test_an_unreported_canary_in_a_count_only_store_is_still_missed(self):
        cfg = self.cfg(classes=dict(self.classes, databases="off", archives="off"))
        res = self.run_to_the_deadline(cfg)
        self.assertTrue(any(".sqlite" in m["location"] for m in res["missed"]), "no ledger row: the scrubber never saw it")


if __name__ == "__main__":
    unittest.main()
