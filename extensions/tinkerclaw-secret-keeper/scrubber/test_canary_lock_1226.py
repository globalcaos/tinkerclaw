"""26 Dec 2026: the nightly scrubber pass met the lock of the 2-minute timer's pass at 02:15, said "busy" after 0 s and read
nothing, so the four database canaries planted that night got no ledger row and were missed. No alarm reached the chat and
the night still counted as finished. Real plumber nights on a scratch home (NightBase); every value is invented."""
import os
import subprocess
import sys
import time
import unittest
from unittest import mock

import canary
import plumber
import plumber_alarm
from test_turn29_canary_night import NightBase


class LockNight(NightBase):
    def hold_lock(self, cfg, seconds):
        """The timer's pass: another process holds the scrubber lock for `seconds` (a forked scrubber would inherit a lock
        held by this process and wait on itself)."""
        os.makedirs(cfg["state_dir"], exist_ok=True)
        path = os.path.join(cfg["state_dir"], "scrubber.lock")
        code = "import fcntl,sys,time; f=open(sys.argv[1],'w'); fcntl.flock(f,fcntl.LOCK_EX); print('held',flush=True); time.sleep(float(sys.argv[2]))"
        p = subprocess.Popen([sys.executable, "-c", code, path, str(seconds)], stdout=subprocess.PIPE, text=True)
        self.assertEqual(p.stdout.readline().strip(), "held")
        self.addCleanup(lambda: (p.kill(), p.wait()))

    def test_a_timer_pass_holding_the_lock_is_waited_out_and_every_canary_is_caught(self):
        cfg = self.cfg()
        self.hold_lock(cfg, 3)
        real_check = canary.check

        def check_without_timer_passes(cfg_, clock=time.time):
            self.clock.t += 3600  # past the deadline, and no timer pass ran: only the nightly pass can have reported them
            return real_check(cfg_, clock=clock)
        with mock.patch.object(plumber, "SCRUBBER_LOCK_WAIT", 30), mock.patch.object(canary, "check", check_without_timer_passes):
            rc, report = self.night(cfg)
        self.assertFalse(self.row(report, "scrubber pass").startswith("busy"), report)
        self.assertNotIn("keeper-canary.sqlite", report.split("## CANARY MISSED", 1)[-1] if "## CANARY MISSED" in report else "")
        self.assertNotIn("did not run: another scrubber pass", report)  # (file canaries wait for the timer's later passes)
        reg = canary.load_registry(cfg)
        db = [e for e in reg["canaries"] if e["path"].endswith("keeper-canary.sqlite")]
        self.assertEqual(len(db), 4)
        self.assertEqual({e.get("result") for e in db}, {"reported"})

    def test_the_26_dec_night_is_not_complete_not_clean_and_alarms_the_chat_at_once(self):
        cfg = self.cfg()
        self.hold_lock(cfg, 3600)  # the lock stays taken all night: nothing reads the planted database rows
        real_check = canary.check

        def check_after_the_deadline(cfg_, clock=time.time):
            self.clock.t += 3600  # the canaries' 10-minute deadline is long past, and no scrubber pass ran
            return real_check(cfg_, clock=clock)
        sent = []
        with mock.patch.object(plumber, "SCRUBBER_LOCK_WAIT", 1), mock.patch.object(canary, "check", check_after_the_deadline), \
                mock.patch.object(plumber_alarm, "send", lambda chat, line: sent.append((chat, line)) or True), \
                mock.patch.dict(os.environ, {"KEEPER_ALARM_CHAT": "agent:main:test:alarm"}):
            rc, report = self.night(cfg)
        self.assertIn("## CANARY MISSED (priority one)", report)
        self.assertIn("keeper-canary.sqlite insert@", report)
        self.assertIn("## NOT COMPLETE", report)
        self.assertIn("The scrubber's pass did not run: another scrubber pass held its lock", report)
        self.assertEqual(self.row(report, "finished nights in a row, tonight included"), "0")
        self.assertEqual(rc, 3)  # not complete: louder than the old exit 1 ("missed_canary", taken for a good night)
        self.assertEqual(len(sent), 1, sent)
        chat, line = sent[0]
        self.assertEqual(chat, "agent:main:test:alarm")
        self.assertIn("planted test keys (canaries) were NOT caught", line)
        self.assertEqual(line.count("\n"), 0)
        self.assertNotIn("drill", line)  # places and counts only: the canary bodies start with "drill"

    def test_a_missed_canary_night_does_not_count_as_clean(self):
        self.assertTrue(plumber._report_finished("# report\n## Summary\n"))
        self.assertFalse(plumber._report_finished("# report\n## CANARY MISSED (priority one)\n\n- x insert@1 d2-x\n"))

    def test_the_morning_alarm_names_missed_canaries(self):
        cfg = self.cfg()
        rdir = os.path.join(cfg["state_dir"], "reports")
        os.makedirs(rdir, exist_ok=True)
        now = time.time()
        with open(os.path.join(rdir, "plumber-report-%s.md" % time.strftime("%Y-%m-%d", time.gmtime(now))), "w") as f:
            f.write("# r\n\n## CANARY MISSED (priority one)\n\n- a insert@81 d2-a\n- a insert@82 d2-b\n\n## Summary\n")
        self.assertEqual(plumber_alarm.plumber_problem(cfg, now, False), "2 planted test keys (canaries) were NOT caught")


if __name__ == "__main__":
    unittest.main()
