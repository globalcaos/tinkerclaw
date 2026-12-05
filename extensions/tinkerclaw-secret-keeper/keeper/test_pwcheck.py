"""Tests of the root password check helper (install/keeper-pwcheck.py) on scratch: a scratch shadow file whose hashes
are made here (openssl passwd -6, and libcrypt for yescrypt), FAKE passwords only, an injected clock.

Covers: right, wrong; the 5th wrong try locks for 15 minutes and the lock holds even for the right password; the lock
ends; a right try clears the count; the count survives a restart; a damaged or unreadable state fails closed; a caller
with another uid is refused and nothing is read; overlong, empty and NUL inputs; a locked, empty, expired or unknown
account; a yescrypt hash; no input in the state file or the log; the real program over its socket, bound by itself and
handed over by socket activation (fd 3); a silent client cannot hang it.
"""
import ctypes
import ctypes.util
import glob
import importlib.util
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PROGRAM = os.path.join(os.path.dirname(HERE), "install", "keeper-pwcheck.py")
SCRATCH = "/tmp/jarvis/registry-tests"

RIGHT = b"FAKE-owner-passw0rd-pwcheck"
WRONGS = [b"FAKE-wrong-%d-pwcheck" % i for i in range(8)]
USER = "example-owner"


def load():
    spec = importlib.util.spec_from_file_location("keeper_pwcheck", PROGRAM)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def sha512_hash(password):
    return subprocess.run(["openssl", "passwd", "-6", "-stdin"], input=password, capture_output=True,
                          check=True).stdout.decode().strip()


def libcrypt_hash(password, prefix):
    """A hash made by libcrypt itself (crypt_gensalt + crypt), or None when this libcrypt cannot make one."""
    name = ctypes.util.find_library("crypt") or (glob.glob("/usr/lib/*/libcrypt.so.1") + [None])[0]
    if not name:
        return None
    lib = ctypes.CDLL(name)
    if not hasattr(lib, "crypt_gensalt"):
        return None
    lib.crypt_gensalt.restype = ctypes.c_char_p
    lib.crypt_gensalt.argtypes = [ctypes.c_char_p, ctypes.c_ulong, ctypes.c_char_p, ctypes.c_int]
    setting = lib.crypt_gensalt(prefix.encode(), 0, None, 0)
    if not setting:
        return None
    lib.crypt.restype = ctypes.c_char_p
    lib.crypt.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
    out = lib.crypt(password, setting)
    if not out or not out.startswith(prefix.encode()):
        return None
    return out.decode()


def shadow_line(user, h, expire=""):
    return "%s:%s:20000:0:99999:7::%s:\n" % (user, h, expire)


class Clock:
    def __init__(self, t=1_900_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pw = load()
        cls.hash = sha512_hash(RIGHT)

    def setUp(self):
        os.makedirs(SCRATCH, exist_ok=True)
        self.tmp = tempfile.mkdtemp(prefix="pwcheck-", dir=SCRATCH)
        self.shadow = os.path.join(self.tmp, "shadow")
        self.state = os.path.join(self.tmp, "state", "state.json")
        os.makedirs(os.path.dirname(self.state), mode=0o700)
        self.write_shadow([shadow_line("example-other", "*"), shadow_line(USER, self.hash)])
        self.clock = Clock()
        self.logged = []

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_shadow(self, lines):
        with open(self.shadow, "w") as f:
            f.writelines(lines)

    def checker(self, user=USER):
        return self.pw.Checker(user, self.shadow, self.state, clock=self.clock, log=self.logged.append)

    def everything_printed_or_stored(self):
        out = "\n".join(self.logged)
        if os.path.exists(self.state):
            with open(self.state, errors="replace") as f:
                out += "\n" + f.read()
        return out


class TestAnswers(Base):
    def test_right_and_wrong(self):
        c = self.checker()
        self.assertEqual(c.answer(RIGHT), "yes")
        self.assertEqual(c.answer(WRONGS[0]), "no")
        self.assertEqual(c.answer(RIGHT + b"\n"), "yes", "one trailing newline is stripped")
        self.assertEqual(c.answer(RIGHT + b"\n\n"), "no", "only one")
        self.assertEqual(c.answer(b" " + RIGHT), "no", "nothing else is stripped")

    def test_hash_from_openssl_matches_libcrypt(self):
        self.assertEqual(self.pw.crypt_hash(RIGHT, self.hash), self.hash)
        self.assertNotEqual(self.pw.crypt_hash(WRONGS[0], self.hash), self.hash)

    def test_fifth_wrong_locks_and_the_lock_holds_for_the_right_password(self):
        c = self.checker()
        for i in range(4):
            self.assertEqual(c.answer(WRONGS[i]), "no")
            self.clock.t += 10
        self.assertEqual(c.answer(WRONGS[4]), "locked 900")
        self.assertEqual(c.answer(RIGHT), "locked 900")
        self.clock.t += 300
        self.assertEqual(c.answer(RIGHT), "locked 600")
        self.assertIn("no (2 of 5)", self.logged)
        self.assertIn("locked", self.logged)

    def test_lock_ends_after_fifteen_minutes(self):
        c = self.checker()
        for w in WRONGS[:5]:
            c.answer(w)
        self.clock.t += 899
        self.assertEqual(c.answer(RIGHT), "locked 1")
        self.clock.t += 1
        self.assertEqual(c.answer(RIGHT), "yes")

    def test_old_failures_fall_out_of_the_window(self):
        c = self.checker()
        for w in WRONGS[:4]:
            self.assertEqual(c.answer(w), "no")
        self.clock.t += 901
        self.assertEqual(c.answer(WRONGS[4]), "no", "the first four are older than 15 minutes")

    def test_right_try_clears_the_count(self):
        c = self.checker()
        for w in WRONGS[:4]:
            self.assertEqual(c.answer(w), "no")
        self.assertEqual(c.answer(RIGHT), "yes")
        for w in WRONGS[4:8]:
            self.assertEqual(c.answer(w), "no")
        self.assertIn("no (4 of 5)", self.logged)

    def test_count_survives_a_restart(self):
        c = self.checker()
        for w in WRONGS[:3]:
            self.assertEqual(c.answer(w), "no")
        c2 = self.checker()
        self.assertEqual(c2.answer(WRONGS[3]), "no")
        self.assertEqual(c2.answer(WRONGS[4]), "locked 900")
        self.clock.t += 60
        self.assertEqual(self.checker().answer(RIGHT), "locked 840", "the lock survives a restart too")

    def test_state_file_is_private_and_holds_only_times(self):
        c = self.checker()
        c.answer(WRONGS[0])
        st = os.stat(self.state)
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o600)
        with open(self.state) as f:
            data = json.load(f)
        self.assertEqual(set(data), {"failures", "locked_until"})
        self.assertTrue(all(isinstance(x, (int, float)) for x in data["failures"]))
        self.assertEqual([f for f in os.listdir(os.path.dirname(self.state))], ["state.json"], "no temp file left")

    def test_damaged_state_fails_closed(self):
        for garbage in ("{not json", "[1, 2]", '{"failures": "x", "locked_until": 0}', '{"failures": [], "locked_until": "soon"}',
                        '{"failures": [NaN], "locked_until": 0}', ""):
            with self.subTest(garbage=garbage):
                with open(self.state, "w") as f:
                    f.write(garbage)
                self.logged.clear()
                c = self.checker()
                self.assertEqual(c.answer(RIGHT), "locked 900")
                self.clock.t += 900
                self.assertEqual(c.answer(RIGHT), "yes", "the fail-closed lock is 15 minutes, then normal")
                self.assertIn("state damaged, locked", self.logged)

    def test_unreadable_state_fails_closed(self):
        os.mkdir(self.state)  # a folder where the file should be: open() fails with something other than 'missing'
        c = self.checker()
        self.assertEqual(c.answer(RIGHT), "locked 900")
        os.rmdir(self.state)

    def test_a_clock_that_went_back_locks_no_longer_than_one_lock(self):
        with open(self.state, "w") as f:
            json.dump({"failures": [], "locked_until": self.clock.t + 10 ** 9}, f)
        c = self.checker()
        self.assertEqual(c.answer(RIGHT), "locked 900")
        self.clock.t += 900
        self.assertEqual(c.answer(RIGHT), "yes")

    def test_missing_state_is_a_fresh_start(self):
        self.assertEqual(self.checker().answer(RIGHT), "yes")

    def test_overlong_input_is_wrong_and_counts(self):
        c = self.checker()
        self.assertEqual(c.answer(RIGHT + b"x" * (1025 - len(RIGHT))), "no")
        self.assertEqual(c.answer(b"y" * 5000), "no")
        self.assertIn("no (2 of 5)", self.logged)

    def test_empty_input_is_wrong_and_counts(self):
        c = self.checker()
        self.assertEqual(c.answer(b""), "no")
        self.assertEqual(c.answer(b"\n"), "no")
        self.assertIn("no (2 of 5)", self.logged)

    def test_nul_inside_is_wrong(self):
        c = self.checker()
        self.assertEqual(c.answer(RIGHT + b"\x00tail"), "no", "libcrypt would stop at the NUL")

    def test_locked_or_empty_hash_is_no(self):
        for h in ("!" + self.hash, "!!", "*", "*LK*" + self.hash, "", "!*"):
            with self.subTest(h=h):
                self.write_shadow([shadow_line(USER, h)])
                self.assertEqual(self.checker().answer(RIGHT), "no")
                self.clock.t += 1000

    def test_expired_account_is_no(self):
        today = int(self.clock.t // 86400)
        self.write_shadow([shadow_line(USER, self.hash, expire=str(today - 1))])
        self.assertEqual(self.checker().answer(RIGHT), "no")
        self.write_shadow([shadow_line(USER, self.hash, expire=str(today + 30))])
        self.assertEqual(self.checker().answer(RIGHT), "yes", "an expiry in the future is fine")

    def test_unknown_account_is_no(self):
        self.assertEqual(self.checker(user="example-nobody").answer(RIGHT), "no")

    def test_missing_shadow_is_no(self):
        os.unlink(self.shadow)
        self.assertEqual(self.checker().answer(RIGHT), "no")

    def test_yescrypt(self):
        h = libcrypt_hash(RIGHT, "$y$")
        if not h:
            self.skipTest("this libcrypt cannot make a yescrypt hash")
        self.write_shadow([shadow_line(USER, h)])
        c = self.checker()
        self.assertEqual(c.answer(RIGHT), "yes")
        self.assertEqual(c.answer(WRONGS[0]), "no")

    def test_no_input_in_state_or_log(self):
        c = self.checker()
        for w in WRONGS[:6]:
            c.answer(w)
        self.clock.t += 900
        c.answer(RIGHT)
        c.answer(b"z" * 3000)
        seen = self.everything_printed_or_stored()
        for secret in [RIGHT] + WRONGS[:6]:
            self.assertNotIn(secret.decode(), seen)
            self.assertNotIn(secret.hex(), seen)
        self.assertNotIn("zzz", seen)
        self.assertNotIn(self.hash, seen)
        self.assertNotIn(str(len(RIGHT)), "\n".join(self.logged), "not even the length")


class Running:
    """The real program as a subprocess, listening on a scratch socket."""

    def __init__(self, base, allow_uid, activated=False, read_timeout=None):
        self.sock = os.path.join(base.tmp, "pwcheck.sock")
        args = ["--user", USER, "--shadow", base.shadow, "--state", base.state, "--allow-uid", str(allow_uid)]
        if read_timeout is not None:
            args += ["--read-timeout", str(read_timeout)]
        self.listener = None
        if activated:  # what systemd does: the bound socket as fd 3, LISTEN_PID = the program's own pid
            self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.listener.bind(self.sock)
            self.listener.listen(8)
            shim = ("import os,sys; os.dup2(int(sys.argv[1]), 3); os.environ['LISTEN_PID'] = str(os.getpid()); "
                    "os.environ['LISTEN_FDS'] = '1'; os.execv(sys.executable, [sys.executable, '-I'] + sys.argv[2:])")
            cmd = [sys.executable, "-I", "-c", shim, str(self.listener.fileno()), PROGRAM] + args
            pass_fds = (self.listener.fileno(),)
        else:
            cmd = [sys.executable, "-I", PROGRAM, "--socket", self.sock] + args
            pass_fds = ()
        self.err = open(os.path.join(base.tmp, "stderr.txt"), "w+")
        self.proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=self.err, pass_fds=pass_fds)
        deadline = time.time() + 10
        while not os.path.exists(self.sock) and time.time() < deadline:
            time.sleep(0.05)

    def ask(self, data, close_write=True, timeout=15):
        deadline = time.time() + 10
        while True:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                s.connect(self.sock)
                break
            except (FileNotFoundError, ConnectionRefusedError):
                s.close()
                if time.time() > deadline:
                    raise
                time.sleep(0.05)
        s.settimeout(timeout)
        with s:
            try:  # a refused caller may find the helper already gone: its answer is still in the queue
                if data:
                    s.sendall(data)
                if close_write:
                    s.shutdown(socket.SHUT_WR)
            except (BrokenPipeError, ConnectionResetError):
                pass
            out = b""
            while True:
                try:
                    part = s.recv(4096)
                except ConnectionResetError:
                    break
                if not part:
                    break
                out += part
        return out.decode()

    def stop(self):
        self.proc.terminate()
        self.proc.wait(10)
        if self.listener:
            self.listener.close()
        self.err.seek(0)
        text = self.err.read()
        self.err.close()
        return text


class TestProgram(Base):
    def test_over_its_own_socket(self):
        r = Running(self, os.getuid())
        try:
            self.assertEqual(r.ask(RIGHT), "yes\n")
            self.assertEqual(r.ask(RIGHT + b"\n"), "yes\n")
            self.assertEqual(r.ask(WRONGS[0]), "no\n")
            for w in WRONGS[1:5]:
                last = r.ask(w)
            self.assertEqual(last, "locked 900\n")
            self.assertRegex(r.ask(RIGHT), r"^locked (899|900)\n$")
        finally:
            err = r.stop()
        self.assertIn("yes", err)
        self.assertIn("no (1 of 5)", err)
        for secret in [RIGHT] + WRONGS[:5]:
            self.assertNotIn(secret.decode(), err)
        self.assertNotIn(self.hash, err)

    def test_socket_activation_fd3(self):
        r = Running(self, os.getuid(), activated=True)
        try:
            self.assertEqual(r.ask(RIGHT), "yes\n")
            self.assertEqual(r.ask(WRONGS[0]), "no\n")
        finally:
            r.stop()

    def test_other_uid_is_refused_and_nothing_is_read(self):
        r = Running(self, os.getuid() + 1)
        try:
            self.assertEqual(r.ask(RIGHT), "refused\n")
            self.assertEqual(r.ask(WRONGS[0]), "refused\n")
        finally:
            err = r.stop()
        self.assertIn("refused uid %d" % os.getuid(), err)
        self.assertFalse(os.path.exists(self.state), "a refused caller is no try at all")
        self.assertNotIn(RIGHT.decode(), err)

    def test_a_silent_client_cannot_hang_it(self):
        r = Running(self, os.getuid(), read_timeout=1)
        try:
            t0 = time.time()
            self.assertEqual(r.ask(b"", close_write=False), "error\n")
            self.assertLess(time.time() - t0, 5)
            self.assertEqual(r.ask(RIGHT), "yes\n", "served the next one")
        finally:
            r.stop()

    def test_overlong_over_the_socket(self):
        r = Running(self, os.getuid())
        try:
            self.assertEqual(r.ask(b"q" * 200000), "no\n")
            self.assertEqual(r.ask(RIGHT), "yes\n")
        finally:
            err = r.stop()
        self.assertIn("no (1 of 5)", err)
        self.assertNotIn("200000", err)


if __name__ == "__main__":
    unittest.main()
