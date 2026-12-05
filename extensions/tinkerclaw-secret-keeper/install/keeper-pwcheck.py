#!/usr/bin/env python3
"""The password check helper (turn 25): answers yes or no to "is this the owner account's system password?".

FOR: the keeper's web page opens the secret registry only after the machine owner types the SYSTEM password of his
     account. The keeper runs as its own user and cannot read /etc/shadow, so this minimal ROOT program checks it:
     socket-activated by systemd, it accepts only the keeper user (SO_PEERCRED), checks ONE fixed account (set in the
     root-owned unit, never by the caller), answers one line and closes. It logs outcomes only and stores no password.
DERIVED: 2026-12-03, turn 25. Python 3.13 has no `crypt` module, so the hash is checked with libcrypt through ctypes
     (libxcrypt: yescrypt $y$, sha512 $6$, ...), compared with hmac.compare_digest. Root with an EMPTY capability set
     still reads /etc/shadow: root owns it, so plain owner permissions apply and no CAP_DAC_* is needed.
CHANGE: the account and the allowed caller are command-line options in install/keeper-pwcheck.service (@OWNER@ is
     replaced by the installer); the limits are the constants below.

PROTOCOL (unix stream socket, default /run/keeper-pwcheck.sock, made by keeper-pwcheck.socket):
  the client sends the password bytes, then shuts down its writing side; the helper answers ONE line and closes:
    yes                 the password is right (and the failure count is cleared)
    no                  wrong, empty, overlong, a locked/empty/expired/unknown account: each counts as a wrong try
    locked <seconds>    5 wrong tries within 15 minutes lock for 15 minutes; the 5th wrong try itself answers
                        "locked 900"; while locked nothing is checked
    refused             the caller's uid is not the allowed one; nothing is read from it
    error               no input before the read timeout (10 s), or an internal fault
STATE: --state (default /var/lib/keeper-pwcheck/state.json, root-only, 0600, written atomically) holds the times of
  recent failures and the locked-until time, never anything of an input. A damaged or unreadable state file fails
  CLOSED: locked for 15 minutes from the moment it was found.
LOG: stderr only (the journal), outcomes only: "yes", "no (2 of 5)", "locked", "refused uid N". Never the input, its
  length or the hash.
"""
import argparse
import ctypes
import ctypes.util
import glob
import hmac
import json
import math
import os
import pwd
import socket
import struct
import sys
import time

MAX_INPUT = 1024          # bytes of password; one more byte read = overlong
MAX_FAILS = 5             # wrong tries ...
WINDOW = 15 * 60          # ... within this many seconds ...
LOCK_SECONDS = 15 * 60    # ... lock for this long
READ_TIMEOUT = 10.0       # a silent client cannot hang the helper
DRAIN_MAX = 1 << 20       # an overlong input is discarded up to this much, so the client still reads the answer
DUMMY_SETTING = b"$6$FAKEsaltFAKEsalt$"  # an unknown account still costs one hash, like a known one

_lib = None


def _libcrypt():
    global _lib
    if _lib is None:
        name = ctypes.util.find_library("crypt") or next(iter(sorted(glob.glob("/usr/lib/*/libcrypt.so.1"))), None)
        if not name:
            raise OSError("libcrypt not found")
        lib = ctypes.CDLL(name)
        if hasattr(lib, "crypt_rn"):  # libxcrypt: thread-safe, caller-owned buffer, NULL on failure
            lib.crypt_rn.restype = ctypes.c_void_p
            lib.crypt_rn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_int]
        lib.crypt.restype = ctypes.c_char_p
        lib.crypt.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        _lib = lib
    return _lib


def crypt_hash(password, setting):
    """libcrypt's crypt(password, setting) -> the hash as str, or None when libcrypt refuses (bad setting, NUL)."""
    if isinstance(setting, str):
        setting = setting.encode("ascii", "replace")
    if b"\0" in password or b"\0" in setting:
        return None
    lib = _libcrypt()
    if hasattr(lib, "crypt_rn"):
        size = 1 << 16  # larger than libxcrypt's struct crypt_data (32 KiB)
        buf = ctypes.create_string_buffer(size)
        try:
            p = lib.crypt_rn(password, setting, buf, size)
            out = ctypes.string_at(p) if p else None
        finally:
            ctypes.memset(buf, 0, size)
    else:
        out = lib.crypt(password, setting)
    if not out or out.startswith(b"*"):  # "*0" / "*1": libcrypt's failure tokens
        return None
    return out.decode("ascii", "replace")


def shadow_entry(path, user):
    """The account's shadow fields (list of str), or None when the file or the account is missing."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                fields = line.rstrip("\n").split(":")
                if fields and fields[0] == user:
                    return fields + [""] * (9 - len(fields))
    except OSError:
        return None
    return None


def _finite(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


class Checker:
    """The whole decision, without the socket: answer(input bytes) -> the reply line (no newline)."""

    def __init__(self, user, shadow_path, state_path, clock=time.time, log=None):
        self.user, self.shadow_path, self.state_path = user, shadow_path, state_path
        self.clock = clock
        self.log = log or (lambda msg: print("keeper-pwcheck: " + msg, file=sys.stderr, flush=True))
        self.failures, self.locked_until = [], 0.0
        self._load()

    # state ---------------------------------------------------------------------------------------------------------
    def _load(self):
        try:
            with open(self.state_path, "rb") as f:
                raw = f.read(1 << 16)
        except FileNotFoundError:
            return  # first run: nothing counted yet
        except OSError:
            return self._damaged()
        try:
            data = json.loads(raw)
            failures, until = data["failures"], data["locked_until"]
            if not (isinstance(data, dict) and isinstance(failures, list) and all(map(_finite, failures))
                    and _finite(until)):
                raise ValueError
        except (ValueError, TypeError, KeyError, IndexError):
            return self._damaged()
        self.failures, self.locked_until = [float(t) for t in failures], float(until)

    def _damaged(self):
        self.failures, self.locked_until = [], self.clock() + LOCK_SECONDS
        self.log("state damaged, locked")
        self._save()

    def _save(self):
        folder = os.path.dirname(os.path.abspath(self.state_path))
        tmp = "%s.tmp.%d" % (self.state_path, os.getpid())
        body = json.dumps({"failures": self.failures, "locked_until": self.locked_until}).encode()
        try:
            os.makedirs(folder, mode=0o700, exist_ok=True)
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                os.write(fd, body)
                os.fsync(fd)
            finally:
                os.close(fd)
            os.replace(tmp, self.state_path)
            dfd = os.open(folder, os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
            return True
        except OSError:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            self.log("state not saved")  # the count still holds in memory
            return False

    # decision ------------------------------------------------------------------------------------------------------
    def locked_left(self, now):
        if self.locked_until - now > LOCK_SECONDS:  # the clock went back: never longer than one lock from now
            self.locked_until = now + LOCK_SECONDS
        left = self.locked_until - now
        return math.ceil(left) if left > 0 else 0

    def verify(self, data, now):
        """True only for the right password of a usable account. `data` is the raw input."""
        if not data or len(data) > MAX_INPUT:
            return False
        if data.endswith(b"\n"):
            data = data[:-1]
        if not data or b"\0" in data:
            return False
        fields = shadow_entry(self.shadow_path, self.user)
        if fields is None:
            crypt_hash(data, DUMMY_SETTING)
            return False
        stored, expire = fields[1], fields[7].strip()
        if not stored or stored[0] in "!*":
            return False
        if expire:
            try:
                if now >= int(expire) * 86400:
                    return False
            except ValueError:
                return False  # a field we cannot read is not "no expiry"
        out = crypt_hash(data, stored)
        return out is not None and hmac.compare_digest(out.encode(), stored.encode())

    def answer(self, data):
        now = self.clock()
        left = self.locked_left(now)
        if left:
            self.log("locked")
            return "locked %d" % left
        if self.verify(data, now):
            if self.failures or self.locked_until:
                self.failures, self.locked_until = [], 0.0
                self._save()
            self.log("yes")
            return "yes"
        self.failures = [t for t in self.failures if now - t < WINDOW] + [now]  # future = kept
        n = len(self.failures)
        if n >= MAX_FAILS:
            self.failures, self.locked_until = [], now + LOCK_SECONDS
            self._save()
            self.log("no (%d of %d), locked for %d s" % (n, MAX_FAILS, LOCK_SECONDS))
            return "locked %d" % LOCK_SECONDS
        self._save()
        self.log("no (%d of %d)" % (n, MAX_FAILS))
        return "no"


# socket --------------------------------------------------------------------------------------------------------------
def peer_uid(conn):
    _pid, uid, _gid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    return uid


def read_input(conn, timeout=READ_TIMEOUT):
    """Up to MAX_INPUT + 1 bytes, until the client shuts down its writing side. Beyond that the rest is discarded (up
    to DRAIN_MAX) so the client can still read the answer. Raises TimeoutError when the client is silent too long."""
    deadline = time.monotonic() + timeout
    data, extra = b"", 0

    def recv(n):
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError
        conn.settimeout(left)
        try:
            return conn.recv(n)
        except socket.timeout:
            raise TimeoutError from None

    while len(data) <= MAX_INPUT:
        part = recv(MAX_INPUT + 1 - len(data))
        if not part:
            return data
        data += part
    while extra < DRAIN_MAX:
        part = recv(65536)
        if not part:
            break
        extra += len(part)
    return data[:MAX_INPUT + 1]


def handle(conn, checker, allow_uid, read_timeout, log):
    def reply(line):
        conn.settimeout(read_timeout)
        try:
            conn.sendall(line.encode() + b"\n")
        except OSError:
            pass

    uid = peer_uid(conn)
    if uid != allow_uid:
        log("refused uid %d" % uid)
        return reply("refused")
    try:
        data = read_input(conn, read_timeout)
    except (TimeoutError, OSError):
        log("error, no input in time")
        return reply("error")
    try:
        line = checker.answer(data)
    except Exception as e:  # never a traceback: it could carry the input
        log("error (%s)" % type(e).__name__)
        line = "error"
    reply(line)


def serve(listener, checker, allow_uid, read_timeout, log):
    """One connection at a time, forever."""
    while True:
        conn, _ = listener.accept()
        try:
            handle(conn, checker, allow_uid, read_timeout, log)
        except Exception as e:
            log("error (%s)" % type(e).__name__)
        finally:
            conn.close()


def listener_from_env_or_bind(path):
    """The socket systemd handed over as fd 3 (LISTEN_PID = this process), else bind `path` ourselves (tests)."""
    if os.environ.get("LISTEN_PID") == str(os.getpid()) and int(os.environ.get("LISTEN_FDS") or 0) >= 1:
        for k in ("LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"):
            os.environ.pop(k, None)
        s = socket.socket(fileno=3)
        s.set_inheritable(False)
        if s.family != socket.AF_UNIX or s.type != socket.SOCK_STREAM:
            raise SystemExit("fd 3 is not a unix stream socket")
        return s
    try:
        if os.path.exists(path) and not os.path.isdir(path):
            os.unlink(path)
    except OSError:
        pass
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old = os.umask(0o177)
    try:
        s.bind(path)
    finally:
        os.umask(old)
    s.listen(16)
    return s


def main(argv=None):
    ap = argparse.ArgumentParser(description="Answer yes/no for one account's system password, to one caller uid.")
    ap.add_argument("--user", required=True, help="the account whose password is checked (set in the unit)")
    ap.add_argument("--shadow", default="/etc/shadow")
    ap.add_argument("--state", default="/var/lib/keeper-pwcheck/state.json")
    ap.add_argument("--allow-user", default="keeper", help="the only caller (by name)")
    ap.add_argument("--allow-uid", type=int, help="the only caller (by uid); wins over --allow-user")
    ap.add_argument("--socket", default="/run/keeper-pwcheck.sock", help="bound only when systemd passed no socket")
    ap.add_argument("--read-timeout", type=float, default=READ_TIMEOUT)
    a = ap.parse_args(argv)

    def log(msg):
        print("keeper-pwcheck: " + msg, file=sys.stderr, flush=True)

    if a.allow_uid is not None:
        allow_uid = a.allow_uid
    else:
        try:
            allow_uid = pwd.getpwnam(a.allow_user).pw_uid
        except KeyError:
            log("no such caller account; refusing to start")
            return 2
    try:
        _libcrypt()
    except OSError:
        log("libcrypt not found; refusing to start")
        return 2
    checker = Checker(a.user, a.shadow, a.state, log=log)
    listener = listener_from_env_or_bind(a.socket)
    log("ready")
    try:
        serve(listener, checker, allow_uid, a.read_timeout, log)
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
