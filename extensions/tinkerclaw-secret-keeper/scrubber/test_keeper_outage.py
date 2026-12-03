"""Turn 19: what the keeper outage of 2026-11-29 exposed, on the scrubber's side. A fake keeper on a unix socket."""
import contextlib
import io
import json
import os
import socket
import threading
import unittest

import scrubberd
from test_scrubberd import KEY1, KEY2, KEY3, Base, msg


class FakeKeeper:
    def __init__(self, path, mode="ok"):
        self.path, self.mode, self.confirms = path, mode, []
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.bind(path)
        self.sock.listen(8)
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            with c:
                buf = b""
                while not buf.endswith(b"\n"):
                    part = c.recv(65536)
                    if not part:
                        break
                    buf += part
                if not buf:
                    continue
                req = json.loads(buf)
                if req.get("op") == "confirm":
                    self.confirms.append(req["handle"])
                    out = {"ok": True, "id": req["handle"]} if self.mode == "ok" else {"ok": False, "status": 429, "error": "quota: new vault bytes per day"}
                else:
                    out = {"ok": True, "counted": True}
                c.sendall((json.dumps(out) + "\n").encode())

    def stop(self):
        self.sock.close()
        if os.path.exists(self.path):
            os.remove(self.path)


class TestOutage(Base):
    classes = {"transcripts": "enforce", "logs": "off", "databases": "off", "archives": "off"}

    def sock(self):
        return os.path.join(self.tmp, "no-keeper.sock")  # Base's keeper_socket

    def last(self):
        return json.load(open(os.path.join(self.state, "last-pass.json")))

    def status_text(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            scrubberd.main(["status", "--config", os.path.join(self.tmp, "scrubber.json")])
        return buf.getvalue()

    def three_keys(self):
        p = self.path("agents", "main", "sessions", "s.jsonl")
        self.write(p, msg("a " + KEY1, 0) + "\n" + msg("b " + KEY2, 1) + "\n" + msg("c " + KEY3, 2) + "\n")
        return p

    def test_down_redacts_lists_unconfirmed_says_so_and_confirms_when_back(self):
        p = self.three_keys()
        self.scrub(self.cfg())
        self.clock.t += 301
        res = self.scrub(self.cfg())
        self.assertNotIn(KEY1, self.read(p), "the structural fallback stays: redaction goes on")
        self.assertEqual(res["unconfirmed"], 3)
        self.assertIsNotNone(res["keeper_down_since"])
        text = self.status_text()
        self.assertIn("keeper status=down time=", text)
        self.assertIn("unconfirmed count=3", text)
        k = FakeKeeper(self.sock())
        self.addCleanup(k.stop)
        self.clock.t += 60
        res = self.scrub(self.cfg())
        self.assertIsNone(res["keeper_down_since"])
        self.assertEqual(res["unconfirmed"], 0)
        self.assertEqual(len(k.confirms), 3)

    def test_a_quota_refusal_stops_asking_and_retries_reuse_the_spool_file(self):
        k = FakeKeeper(self.sock(), mode="quota")
        self.addCleanup(k.stop)
        p = self.three_keys()
        self.scrub(self.cfg())
        self.clock.t += 301
        res = self.scrub(self.cfg())
        self.assertEqual(len(k.confirms), 1, "one ask, then the pass stops asking")
        self.assertIn(KEY1, self.read(p), "not redacted: the keeper refused")
        self.assertEqual(res["counts"].get("transcripts.deferred.keeper_quota"), 3)
        spool1 = sorted(f for f in os.listdir(self.spool) if f.endswith(".age"))
        self.clock.t += 600
        res = self.scrub(self.cfg())
        spool2 = sorted(f for f in os.listdir(self.spool) if f.endswith(".age"))
        self.assertEqual(spool1, spool2, "the retry reused the spool file of the earlier attempt")
        self.assertEqual(len(set(k.confirms)), 1)
        self.assertGreaterEqual(res["quota_blocked"], 600)
        self.assertIn("quota_blocked seconds=", self.status_text())
        k.mode = "ok"
        self.clock.t += 60
        self.scrub(self.cfg())
        self.assertNotIn(KEY1, self.read(p))
        self.assertEqual(self.last()["quota_blocked"], 0)


if __name__ == "__main__":
    unittest.main()
