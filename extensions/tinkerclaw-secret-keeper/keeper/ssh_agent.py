"""The keeper's `ssh` verb (plan §4.3, turn 09): Jarvis gets one signature for one login, the private key stays here.

DESIGN (why a hybrid). Two parts, both run by keeperd as the `keeper` user:
  1. An OpenSSH `ssh-agent` on a socket only the keeper can open (ssh_internal_dir, 0700). The keeper loads each Tier A
     key into it with `ssh-add -h DEST ... -H <keeper known_hosts> -`: a DESTINATION CONSTRAINT. The agent then signs
     only inside an SSH session whose server proved, with its host key, that it is one of DEST (the client sends
     `session-bind@openssh.com`, signed by the server; OpenSSH >= 8.9 on both sides). That check is cryptographic and
     done by OpenSSH's own code; doing it here would need Ed25519/RSA verification, which the Python standard library
     does not have, and a home-made verifier is a worse bet than the one every OpenSSH user runs.
  2. This module's filter on ssh_socket (0660, group keeper-clients plus an ACL entry per allowed uid since turn 10,
     caller uid checked with SO_PEERCRED). It speaks
     the agent protocol (draft-miller-ssh-agent) and relays, one upstream connection per client connection, ONLY:
       11 REQUEST_IDENTITIES, 13 SIGN_REQUEST, 27 EXTENSION "session-bind@openssh.com".
     Everything else (add, remove, remove-all, lock, unlock, add-constrained, smartcard, other extensions) is answered
     5 FAILURE without reaching the agent, so a caller cannot strip a constraint, add a key, export one (the protocol
     has no export), or lock the keeper out. One ledger line per sign request: key name, host alias (from the last
     session-bind host key on that connection), result; and (turn 10) one line per minute for a session bound to a
     host no loaded key may sign for. Tier B keys are never loaded (refused until the Door).
WHAT IT DOES NOT STOP: root (docker group) on this Pi can read the vault and attach to the agent. Same honest limit as
     the rest of the keeper on this machine. A login it allows is a full shell on that host for as long as it lasts.
CHANGE: hosts per key = catalogue `ssh_keys.<name>.hosts` (aliases from ~/.ssh/config) intersected with what
     import_ssh.py resolved and wrote to the index (`ssh_hosts`). Moving the keeper to another machine changes the two
     socket paths only.
"""
import base64
import hashlib
import os
import socket
import struct
import subprocess
import tempfile
import threading
import time

import sockacl  # beside this file

ALLOWED_TYPES = {11, 13, 27}
SIGN_REQUEST, EXTENSION, FAILURE = 13, 27, 5
SESSION_BIND = b"session-bind@openssh.com"
MAX_MSG = 256 * 1024


def _recv_exact(conn, n):
    buf = b""
    while len(buf) < n:
        part = conn.recv(n - len(buf))
        if not part:
            return None
        buf += part
    return buf


def read_msg(conn):
    head = _recv_exact(conn, 4)
    if head is None:
        return None
    (n,) = struct.unpack(">I", head)
    if n == 0 or n > MAX_MSG:
        return None
    return _recv_exact(conn, n)


def write_msg(conn, body):
    conn.sendall(struct.pack(">I", len(body)) + body)


def read_string(buf, off):
    (n,) = struct.unpack(">I", buf[off:off + 4])
    return buf[off + 4:off + 4 + n], off + 4 + n


def blob_id(blob):
    """A short name for a public key or host key blob (sha256, 12 hex): logs and maps, never a secret."""
    return hashlib.sha256(blob).hexdigest()[:12]


class SshAgent:
    def __init__(self, cfg, vault, ssh_keys, uid_ok):
        self.cfg, self.vault, self.ssh_keys, self.uid_ok = cfg, vault, ssh_keys, uid_ok
        self.internal = os.path.join(cfg["ssh_internal_dir"], "agent.sock")
        self.proc = None
        self.sock = None
        self.key_names = {}  # blob_id(public key blob) -> key name
        self.host_names = {}  # blob_id(host key blob) -> alias
        self.loaded, self.skipped = [], {}
        self.pubs = {}  # key name -> "type base64" public half (for ssh-add -d on a revoke; public, not a secret)
        self.lock = threading.Lock()
        self.unknown_seen, self.unknown_lock = {}, threading.Lock()  # blob_id(host key) -> monotonic time of its line

    # ------------------------------------------------------------------ start / load
    def start(self):
        os.makedirs(self.cfg["ssh_internal_dir"], mode=0o700, exist_ok=True)
        os.chmod(self.cfg["ssh_internal_dir"], 0o700)
        if os.path.exists(self.internal):
            os.remove(self.internal)
        self.proc = subprocess.Popen([self.cfg["ssh_agent_bin"], "-D", "-a", self.internal],
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if os.path.exists(self.internal):
                break
            time.sleep(0.05)
        else:
            raise SystemExit("keeperd: ssh-agent did not start")
        self.load()
        path = self.cfg["ssh_socket"]
        if os.path.exists(path):
            os.remove(path)
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind(path)
        os.chmod(path, 0o660)
        if self.cfg.get("socket_group"):
            import grp
            os.chown(path, -1, grp.getgrnam(self.cfg["socket_group"]).gr_gid)
        sockacl.grant(path, self.cfg["allowed_uids"], self.cfg.get("setfacl_bin"))  # turn 10: no new login needed
        self.sock.listen(16)
        threading.Thread(target=self._serve, daemon=True).start()
        return self

    def _known_host_blobs(self):
        """dest name -> [host key blobs] from the keeper's own known_hosts (written unhashed by import_ssh.py)."""
        out = {}
        try:
            with open(self.cfg["ssh_known_hosts"], encoding="utf-8") as f:
                for line in f:
                    parts = line.split()
                    if len(parts) >= 3 and not line.startswith("#"):
                        for name in parts[0].split(","):
                            out.setdefault(name, []).append(base64.b64decode(parts[2]))
        except (OSError, ValueError):
            pass
        return out

    def load(self):
        binds, idx = self.vault.bindings(), self.vault.index()
        known = self._known_host_blobs()
        env = dict(os.environ, SSH_AUTH_SOCK=self.internal)
        for name, spec in sorted(self.ssh_keys.items()):
            if spec.get("tier") != "A":
                self.skipped[name] = "tier B: refused until the Door"
                continue
            vid = binds.get("ssh:" + name)
            entry = idx.get(vid) if vid else None
            if not entry:
                self.skipped[name] = "not in the vault"
                continue
            dests = [(alias, dest) for alias, dest in entry.get("ssh_hosts", []) if alias in spec.get("hosts", [])]
            dests = [(alias, dest) for alias, dest in dests if dest in known]
            if not dests:
                self.skipped[name] = "no allowed host with a known host key"
                continue
            if not self._load_one(name, vid, dests, known, env):
                self.skipped[name] = "ssh-add refused it"
                continue
            self.loaded.append(name)
        for name, why in sorted(self.skipped.items()):
            self.vault.ledger("ssh", name, "-", "load", "skipped", why)
        for name in self.loaded:
            self.vault.ledger("ssh", name, "-", "load", "ok", "-")

    def _load_one(self, name, vid, dests, known, env, seconds=None):
        """ssh-add the vault entry with one -h per destination (and -t for a grant). -> True when the agent has it."""
        args = [self.cfg["ssh_add_bin"], "-q", "-H", self.cfg["ssh_known_hosts"]]
        if seconds is not None:
            args += ["-t", str(int(seconds))]
        for _, dest in dests:
            args += ["-h", dest]
        with self.lock:
            listed = self._listed_lines(env)
            before = {line.split()[1] for line in listed}
            value = self.vault.decrypt(vid)
            r = subprocess.run(args + ["-"], input=(value + "\n").encode(), capture_output=True, env=env)
            del value
            after = self._listed_lines(env)
            new = [line for line in after if line.split()[1] not in before]  # the public half, from the agent itself
            if r.returncode != 0 or len(new) != 1:
                return False
            self.pubs[name] = " ".join(new[0].split()[:2])
            self.key_names[blob_id(base64.b64decode(new[0].split()[1]))] = name
            for alias, dest in dests:
                for hb in known[dest]:
                    self.host_names[blob_id(hb)] = alias
            return True

    # ------------------------------------------------------------------ Tier B through a Door grant (turn 12)
    def load_granted(self, name, aliases, seconds):
        """Load a Tier B key for a Door grant: only for `aliases` (inside the catalogue's hosts and the import's) and
        for `seconds` (ssh-add -t: the agent forgets it on its own). A second grant replaces the first.
        -> None when loaded, else the reason (fixed text)."""
        spec = self.ssh_keys.get(name)
        if not spec or spec.get("tier") == "A":
            return "not a Tier B key in the catalogue"
        if seconds < 1:
            return "the grant has ended"
        vid = self.vault.bindings().get("ssh:" + name)
        entry = self.vault.index().get(vid) if vid else None
        if not entry:
            return "not in the vault"
        known = self._known_host_blobs()
        dests = [(a, d) for a, d in entry.get("ssh_hosts", []) if a in aliases and a in spec.get("hosts", []) and d in known]
        if not dests:
            return "no granted host with a known host key"
        self.unload(name, why="replaced")
        ok = self._load_one(name, vid, dests, known, dict(os.environ, SSH_AUTH_SOCK=self.internal), seconds=seconds)
        self.vault.ledger("ssh", name, ",".join(a for a, _ in dests), "grant-load", "ok" if ok else "refused", "%ds" % seconds)
        return None if ok else "ssh-add refused it"

    def unload(self, name, why="revoked"):
        """Remove a key from the agent (a revoke). Uses the public half only."""
        pub = self.pubs.pop(name, None)
        if not pub:
            return False
        env = dict(os.environ, SSH_AUTH_SOCK=self.internal)
        fd, tmp = tempfile.mkstemp(dir=self.cfg["ssh_internal_dir"], prefix=".pub-")
        try:
            with os.fdopen(fd, "w") as f:
                f.write(pub + "\n")
            r = subprocess.run([self.cfg["ssh_add_bin"], "-q", "-d", tmp], capture_output=True, env=env)
        finally:
            os.remove(tmp)
        for b, n in list(self.key_names.items()):
            if n == name:
                del self.key_names[b]
        self.vault.ledger("ssh", name, "-", "unload", "ok" if r.returncode == 0 else "gone", why)
        return r.returncode == 0

    def _listed_lines(self, env):
        r = subprocess.run([self.cfg["ssh_add_bin"], "-L"], capture_output=True, text=True, env=env)
        return [line for line in r.stdout.splitlines() if len(line.split()) >= 2]

    def _listed(self, env):
        r = subprocess.run([self.cfg["ssh_add_bin"], "-L"], capture_output=True, text=True, env=env)
        return {line.split()[1] for line in r.stdout.splitlines() if len(line.split()) >= 2}

    def stop(self):
        try:
            if self.sock:
                self.sock.close()
        finally:
            if self.proc:
                self.proc.kill()
                self.proc.wait(timeout=10)

    # ------------------------------------------------------------------ the filter
    def _note_unknown_host(self, fp):
        """Turn 10: a session bound to a host key that no loaded key may sign for. OpenSSH then hides every key, so no
        sign request (and no sign line) follows; this line is the only trace of a probe of other hosts. One line per
        host key per minute: `ssh - <sha256 of the host key, 12 hex> bind unknown-host`."""
        now = time.monotonic()
        with self.unknown_lock:
            last = self.unknown_seen.get(fp)
            if last is not None and now - last < 60:
                return
            if len(self.unknown_seen) > 1024:
                self.unknown_seen = {k: t for k, t in self.unknown_seen.items() if now - t < 60}
            self.unknown_seen[fp] = now
        self.vault.ledger("ssh", "-", fp, "bind", "unknown-host", "-")

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._one, args=(conn,), daemon=True).start()

    def _one(self, conn):
        up = None
        with conn:
            try:
                _, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
                if not self.uid_ok(uid):
                    self.vault.ledger("ssh", "-", "-", "connect", "refused", "uid")
                    return
                up = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                up.connect(self.internal)
                host = "-"
                while True:
                    msg = read_msg(conn)
                    if msg is None:
                        return
                    t = msg[0]
                    if t not in ALLOWED_TYPES:
                        self.vault.ledger("ssh", "-", host, "op%d" % t, "refused", "not allowed")
                        write_msg(conn, bytes([FAILURE]))
                        continue
                    if t == EXTENSION:
                        ext, off = read_string(msg, 1)
                        if ext != SESSION_BIND:
                            self.vault.ledger("ssh", "-", host, "extension", "refused", "not allowed")
                            write_msg(conn, bytes([FAILURE]))
                            continue
                        hostkey, _ = read_string(msg, off)
                        host = self.host_names.get(blob_id(hostkey))
                        if host is None:
                            host = "unknown-host-" + blob_id(hostkey)
                            self._note_unknown_host(blob_id(hostkey))
                    key = "-"
                    if t == SIGN_REQUEST:
                        blob, _ = read_string(msg, 1)
                        key = self.key_names.get(blob_id(blob), "unknown-key")
                    write_msg(up, msg)
                    reply = read_msg(up)
                    if reply is None:
                        return
                    if t == SIGN_REQUEST:
                        self.vault.ledger("ssh", key, host, "sign", "ok" if reply[0] == 14 else "refused", "-")
                    write_msg(conn, reply)
            except (OSError, struct.error, IndexError):
                return
            finally:
                if up:
                    up.close()
