"""Owned entries (turn 24): values the owner keeps for himself, shown to him at the Door and nowhere else.
FOR: plan 4.3 verb `reveal`, "you see the value in the Door", for a value he types somewhere himself (a VM login, a
     disk's recovery passphrase). The owner's test of 2026-11-29 20:39 asked for a stored login back after his own
     authentication; nothing could show a value, and the login was a plain file Jarvis could read.
DERIVED: the vault (`vault/`, `index.json`, `bindings.json`) holds values a verb uses for Jarvis. An owned entry is a
     different kind: no service is bound to it and no verb reads it. It lives in its OWN folder and index
     (`owned/<id>.age`, `owned.json`) so that no code path of the vault can reach it:
     - the proxy and the ssh verb read `bindings.json` and `vault/` only;
     - the scrubber's adoption (`confirm`) writes `vault/` and `index.json` only, so an adoption can never become an
       owned entry; the only writers of this store are the Door's `owned_add` act (a passkey tap) and the socket op
       `owned_import`, which is root's only.
CHANGE: the size limit and the name rule are here; the Door draws the value for REVEAL_SECONDS.
No value is ever written to a log, the ledger, owned.json or a public view; the only reader of a value is `reveal`,
called by the Door after a verified assertion, and its answer goes to the browser that sent that assertion.
"""
import os
import re
import secrets
import subprocess
import tempfile
import threading
import time

NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$")
MAX_VALUE = 4096  # bytes: a login or a recovery key, not a file
REVEAL_SECONDS = 60
SHOWN_WINDOW = 24 * 3600
OPEN_CAP = 20  # open reveal requests per client
ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"


def new_id():
    return "".join(secrets.choice(ALPHABET) for _ in range(8))


class OwnedError(Exception):
    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status
        self.reason = reason


class Owned:
    def __init__(self, keeper, clock=time.time):
        self.k = keeper
        self.cfg = keeper.cfg
        self.clock = clock
        self.dir = os.path.join(self.cfg["state_dir"], "owned")
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        self.index_path = os.path.join(self.cfg["state_dir"], "owned.json")
        self.req_path = os.path.join(self.cfg["state_dir"], "owned-requests.json")
        self.lock = threading.Lock()

    # ------------------------------------------------------------------ storage (names, notes, times: no value)
    def index(self):
        return self.k.vault._load(self.index_path)

    def requests(self):
        return self.k.vault._load(self.req_path)

    def find(self, name):
        for oid, e in self.index().items():
            if e["name"] == name:
                return oid, e
        return None, None

    @staticmethod
    def check_name(name, note):
        if not isinstance(name, str) or not NAME_RE.match(name):
            raise OwnedError(400, "a name is 1-64 letters, digits, spaces, dots, dashes or underscores")
        if note is not None and (not isinstance(note, str) or len(note) > 200 or re.search(r"[\x00-\x1f\x7f]", note)):
            raise OwnedError(400, "a note is up to 200 printable characters")

    def _opens(self, path):
        """The plaintext length when the file opens with the keeper key, else an error. The plaintext is dropped."""
        r = subprocess.run([self.cfg["age_bin"], "-d", "-i", self.cfg["key"], path], capture_output=True)
        if r.returncode != 0:
            raise OwnedError(422, "does not open with the keeper key")
        n = len(r.stdout)
        del r
        if n == 0 or n > MAX_VALUE:
            raise OwnedError(422, "a value is 1-%d bytes" % MAX_VALUE)
        return n

    def _store(self, name, note, ciphertext, source, by):
        self.check_name(name, note)
        if not ciphertext.startswith(b"age-encryption.org/v1\n") or len(ciphertext) > 64 * 1024:
            raise OwnedError(400, "not an age file")
        with self.lock:
            if self.find(name)[0]:
                raise OwnedError(409, "that name is taken")
            fd, tmp = tempfile.mkstemp(dir=self.dir, prefix=".in-")
            with os.fdopen(fd, "wb") as f:
                f.write(ciphertext)
            os.chmod(tmp, 0o600)
            try:
                length = self._opens(tmp)
            except OwnedError:
                os.remove(tmp)
                raise
            idx = self.index()
            oid = new_id()
            while oid in idx:
                oid = new_id()
            os.replace(tmp, os.path.join(self.dir, oid + ".age"))
            idx[oid] = {"name": name, "note": note or "", "length": length, "created": self.clock(), "source": source,
                        "by": by, "shown": []}
            self.k.vault._save(self.index_path, idx)
        self.k.vault.ledger("owned-add", name, oid, source, by)
        return {"ok": True, "name": name, "id": oid, "length": length}

    def add_value(self, name, note, value, by):
        """The Door: the owner typed the value into the Door page. Encrypted to the keeper's recipients at once."""
        if not isinstance(value, str) or not value:
            raise OwnedError(400, "no value")
        data = value.encode("utf-8")
        if len(data) > MAX_VALUE:
            raise OwnedError(422, "a value is 1-%d bytes" % MAX_VALUE)
        r = subprocess.run([self.cfg["age_bin"], "-R", self.cfg["recipients"]], input=data, capture_output=True)
        del data
        if r.returncode != 0:
            raise OwnedError(500, "could not encrypt")
        return self._store(name, note, r.stdout, "door", by)

    def import_sealed(self, name, note, ciphertext, by):
        """Root: a sealed file that already exists (age to the keeper's recipients). Stored as it is."""
        return self._store(name, note, ciphertext, "root-import", by)

    # ------------------------------------------------------------------ showing
    def reveal(self, name, by, request=None):
        """The value, for the Door's answer to a verified assertion. Never cached, never written."""
        oid, e = self.find(name)
        if not oid:
            raise OwnedError(404, "no such entry")
        r = subprocess.run([self.cfg["age_bin"], "-d", "-i", self.cfg["key"], os.path.join(self.dir, oid + ".age")],
                           capture_output=True)
        if r.returncode != 0:
            raise OwnedError(500, "the entry does not open")
        value = r.stdout.decode("utf-8", "replace")
        del r
        now = self.clock()
        with self.lock:
            idx = self.index()
            idx[oid]["shown"] = [t for t in idx[oid].get("shown", []) if now - t < SHOWN_WINDOW] + [now]
            self.k.vault._save(self.index_path, idx)
            if request:
                self._close(request, "shown", by, now)
        self.k.vault.ledger("reveal", name, oid, by, request or "-")
        return value

    # ------------------------------------------------------------------ the agent asks, and only asks
    def request(self, name, reason, client):
        if not self.find(name)[0]:
            raise OwnedError(404, "no such entry")
        now = self.clock()
        with self.lock:
            reqs = self.requests()
            for rid, r in reqs.items():
                if r["status"] == "open" and r["name"] == name and r["client"] == client:
                    r.update(count=r["count"] + 1, last=now, reason=reason or r.get("reason"))
                    self.k.vault._save(self.req_path, reqs)
                    return rid
            if sum(1 for r in reqs.values() if r["status"] == "open" and r["client"] == client) >= OPEN_CAP:
                raise OwnedError(429, "too many open requests")
            rid = new_id()
            while rid in reqs:
                rid = new_id()
            reqs[rid] = {"name": name, "reason": reason, "client": client, "first": now, "last": now, "count": 1, "status": "open"}
            self.k.vault._save(self.req_path, reqs)
        self.k.vault.ledger("reveal-request", rid, name, client)
        return rid

    def status(self, rid):
        r = self.requests().get(str(rid))
        return r["status"] if r else "unknown"

    def _close(self, rid, status, by, now):
        reqs = self.requests()
        r = reqs.get(rid)
        if not r or r["status"] != "open":
            raise OwnedError(409, "the request is no longer open")
        r.update(status=status, closed=now, by=by)
        self.k.vault._save(self.req_path, reqs)

    def refuse(self, rid, by):
        with self.lock:
            self._close(rid, "refused", by, self.clock())
        self.k.vault.ledger("reveal-refused", rid, by)

    # ------------------------------------------------------------------ what the Door page draws (no value)
    def public(self):
        now = self.clock()
        out = []
        for oid, e in sorted(self.index().items(), key=lambda kv: kv[1]["name"]):
            shown = [t for t in e.get("shown", []) if now - t < SHOWN_WINDOW]
            out.append({"name": e["name"], "note": e.get("note", ""), "file": oid, "created": e.get("created"),
                        "source": e.get("source"), "shown_today": len(shown), "last_shown": max(shown) if shown else None})
        reqs = [dict(r, id=rid) for rid, r in self.requests().items() if r["status"] == "open"]
        return {"entries": out, "requests": sorted(reqs, key=lambda r: -r["last"]), "seconds": REVEAL_SECONDS}
