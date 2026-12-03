"""Adoption of a found secret (plan 4.2, 4.7, Appendix C): encrypt to TWO recipients, spool, record, return a handle.
Standard library only; the encryption is the `age` program (plan 4.2: a standard format, two public keys).

FOR: the step before any redaction. A value is adopted first, its spool file is checked, and only then may a store be
     changed (redact.py enforces the order).
DERIVED: 2026-11-27, turn 03 (units 2.2 and 2.3 on scratch stores only). Nothing here is wired to a real store.
CHANGE: the recipients, the spool folder and the record file are arguments, never constants. The tier and service
     guesses in guess() are a starting table: the keeper's catalogue replaces them.

The value never touches disk unencrypted, a log or stdout: it goes to `age` on its standard input and the cipher text
comes back on its standard output, which is written to the spool through a temporary file in the same folder (0600,
fsync, rename). Errors never carry the value. The adoption record (Appendix C) holds no value and, following plan 4.9
rule 5, a digest only for a value of 20 or more characters.

Handle: [[SECRET:xxxxxxxx]], eight characters of the lower-case base32 alphabet. That is 19 bytes (9 + 8 + 2); the plan's
Appendix C says 20, which does not add up. A secret shorter than the handle is replaced by '#' characters of its own
length instead (redact.py) so a transcript line never grows.
"""
import datetime
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import safeout  # noqa: E402

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "keeper"))
import keeper_client  # noqa: E402

ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
HANDLE_RE = re.compile(r"^\[\[SECRET:([a-z2-7]{8})\]\]$")
RECIPIENT_RE = re.compile(r"^age1[0-9a-z]{58}$")
HANDLE_LEN = len("[[SECRET:") + 8 + len("]]")

CROWN_RULES = {"d2-stripe-live", "d2-pem-private-key", "d2-github-token", "d2-github-fine-grained", "d2-gitlab", "d2-tailscale", "d2-npm"}


class AdoptError(Exception):
    """Adoption failed. The message never holds a value."""


def age_binary():
    path = os.environ.get("AGE_BIN") or shutil.which("age") or os.path.expanduser("~/.local/bin/age")
    if not os.path.exists(path):
        raise AdoptError("age is not installed")
    return path


def read_recipients(path, minimum=2):
    """Public keys from an age recipients file (one per line, # comments). At least two: keeper and recovery."""
    out = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if not RECIPIENT_RE.match(line):
                raise AdoptError("the recipients file holds a line that is not an age public key")
            out.append(line)
    if len(set(out)) < minimum:
        raise AdoptError("adoption needs at least %d different recipients (keeper and recovery)" % minimum)
    return out


def new_handle_id(spool):
    for _ in range(100):
        hid = "".join(secrets.choice(ALPHABET) for _ in range(8))
        if not os.path.exists(os.path.join(spool, hid + ".age")):
            return hid
    raise AdoptError("could not draw a fresh handle")


def handle_text(hid):
    return "[[SECRET:%s]]" % hid


def parse_handle(text):
    m = HANDLE_RE.match(text if text.startswith("[[") else handle_text(text))
    if not m:
        raise AdoptError("not a handle")
    return m.group(1)


def encrypt(data, recipients):
    cmd = [age_binary()]
    for r in recipients:
        cmd += ["-r", r]
    p = subprocess.run(cmd, input=data, capture_output=True)
    if p.returncode != 0 or not p.stdout.startswith(b"age-encryption.org/v1"):
        raise AdoptError("age could not encrypt")
    return p.stdout


def decrypt(path, identity):
    p = subprocess.run([age_binary(), "-d", "-i", identity, path], capture_output=True)
    if p.returncode != 0:
        raise AdoptError("age could not decrypt with this identity")
    return p.stdout


def structural_ok(path, recipients):
    """Without the private key: the file is an age file addressed to exactly these recipients. Weaker than decrypting."""
    with open(path, "rb") as f:
        head = f.read(4096).split(b"\n")
    if not head or head[0] != b"age-encryption.org/v1":
        return False
    stanzas = 0
    for line in head[1:]:
        if line.startswith(b"---"):
            break
        if line.startswith(b"-> X25519 "):
            stanzas += 1
    return stanzas == len(recipients)


def write_spool(spool, name, ciphertext):
    os.makedirs(spool, exist_ok=True)
    final = os.path.join(spool, name)
    tmp = final + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(fd, ciphertext)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, final)
    return final


def guess(rule):
    tier = "B" if rule in CROWN_RULES else ("?" if rule.startswith("d3-") else "A")
    service = re.sub(r"^d[23]-", "", rule)
    return tier, service


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


FLAGS = {"yes", "no", "unknown"}
STATUSES = {"new", "duplicate", "dead", "live", "canary"}
RECORD_FIELDS = {
    "kind": lambda v: v if v in ("adoption", "line", "cell") else _bad("kind"),
    "handle": lambda v: parse_handle(str(v)),
    "tier_guess": lambda v: v if v in ("A", "B", "?") else _bad("tier"),
    "service_guess": lambda v: safeout.ident(v),
    "detector": lambda v: safeout._rule(v),
    "first_seen": lambda v: safeout._time(v),
    "sightings": lambda v: int(safeout._int(v)),
    "reached_provider": lambda v: v if v in FLAGS else _bad("flag"),
    "reached_git": lambda v: v if v in FLAGS else _bad("flag"),
    "reached_whatsapp": lambda v: v if v in FLAGS else _bad("flag"),
    "exposed_to_jarvis": lambda v: v if v in FLAGS else _bad("flag"),
    "status": lambda v: v if v in STATUSES else _bad("status"),
    "needs_rotation": lambda v: v if v in FLAGS else _bad("flag"),
    "digest": lambda v: None if v is None else safeout._hex12(v),
    "length_class": lambda v: v if v in ("handle", "hashes") else _bad("length class"),
    "store": lambda v: safeout.ident(v),
    "location": lambda v: safeout._location(v),
    "object": lambda v: safeout.ident(v),
    "redacted_sha256": lambda v: v if re.match(r"^[0-9a-f]{64}$", str(v)) else _bad("hash"),
    "offset": lambda v: int(safeout._int(v)),
    # turn 21: the real file for undo (location is masked by safe_path: a forensic name has a 32-character run, so
    # undo could not find the file). Read by undo only, never printed; the state already keys entries by real path.
    "file": lambda v: v if (isinstance(v, str) and v.startswith("/") and re.match(r"^[ -~]{1,4096}$", v)) else _bad("file"),
}


def _bad(what):
    raise safeout.Unsafe("record field not allowed: " + what)


def write_record(path, **fields):
    """One JSON line of validated fields. A field not in RECORD_FIELDS, or a value not valid for it, is refused."""
    clean = {}
    for k, v in fields.items():
        if k not in RECORD_FIELDS:
            raise safeout.Unsafe("record field not on the whitelist: " + k)
        clean[k] = RECORD_FIELDS[k](v)
    line = json.dumps(clean, separators=(",", ":"), sort_keys=True)
    if not safeout._clean(line):
        raise safeout.Unsafe("a record line holds a secret shape")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, (line + "\n").encode("ascii"))
        os.fsync(fd)
    finally:
        os.close(fd)


class Adopter:
    def __init__(self, spool, recipients_file, records=None, identity=None, keeper_socket=None):
        self.spool = spool
        self.recipients = read_recipients(recipients_file)
        self.records = records or os.path.join(spool, "records.jsonl")
        self.identity = identity  # the keeper's private key: tests and drills only; a scrubber never holds it
        self.keeper_socket = keeper_socket  # when the keeper runs, it confirms each adoption (turn 07)
        self.meta = {}
        self.counts = {}
        os.makedirs(spool, exist_ok=True)
        # turn 19: a spool file of an attempt the keeper did not confirm is reused by the next attempt for the same
        # value (no new file per retry: 30,921 spool files for 15,287 handles on 2026-11-29), and every adoption made
        # without the keeper is listed as unconfirmed until the keeper confirms it in the background
        self.attempts_path = os.path.join(spool, "attempts.json")
        self.unconfirmed_path = os.path.join(spool, "unconfirmed.json")
        self.quota_blocked = False  # the keeper refused on its quota in this run: ask no more
        self.keeper_seen = None  # True: answered, False: unreachable, None: not asked

    def _jload(self, p):
        try:
            with open(p, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def _jsave(self, p, obj):
        tmp = p + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, separators=(",", ":"))
        os.replace(tmp, p)

    def mark_unconfirmed(self, hids, when=None):
        u = self._jload(self.unconfirmed_path)
        for h in hids:
            u.setdefault(h, when or now_iso())
        self._jsave(self.unconfirmed_path, u)

    def adopt(self, value, rule, store="-", sighted_at=None, status="new"):
        """Encrypt value to every recipient, spool it, record it, return the handle id. The value stays in memory.
        status "canary": a value the drill planted (canary.py); it is redacted like any other and never needs rotation."""
        data = value.encode("utf-8")
        dig = "%s|%s" % (safeout.value_digest(value), store)
        att = self._jload(self.attempts_path)
        old = att.get(dig)
        if old and os.path.exists(self.spool_path(old)):
            self.counts["attempt_reused"] = self.counts.get("attempt_reused", 0) + 1
            tier, service = guess(rule)
            self.meta.setdefault(old, {"detector": rule, "service_guess": service, "tier_guess": tier,
                                       "source": store if store != "-" else "unknown", "exposed_to_jarvis": "yes",
                                       "needs_rotation": "no" if status == "canary" else ("yes" if rule.startswith("d2-") else "unknown")})
            self._digest_of = getattr(self, "_digest_of", {})
            self._digest_of[old] = dig
            return old
        hid = new_handle_id(self.spool)
        write_spool(self.spool, hid + ".age", encrypt(data, self.recipients))
        att[dig] = hid
        self._jsave(self.attempts_path, att)
        self._digest_of = getattr(self, "_digest_of", {})
        self._digest_of[hid] = dig
        tier, service = guess(rule)
        write_record(
            self.records, kind="adoption", handle=hid, tier_guess=tier, service_guess=service, detector=rule,
            first_seen=sighted_at or now_iso(), sightings=1, reached_provider="unknown", reached_git="unknown",
            reached_whatsapp="unknown", exposed_to_jarvis="yes", status=status,
            needs_rotation="no" if status == "canary" else ("yes" if rule.startswith("d2-") else "unknown"),
            digest=safeout.value_digest(value), length_class="handle" if len(value) >= HANDLE_LEN else "hashes", store=store if store != "-" else "unknown",
        )
        self.meta[hid] = {"detector": rule, "service_guess": service, "tier_guess": tier, "source": store if store != "-" else "unknown",
                          "exposed_to_jarvis": "yes", "needs_rotation": "no" if status == "canary" else ("yes" if rule.startswith("d2-") else "unknown")}
        return hid

    def spool_path(self, hid):
        return os.path.join(self.spool, hid + ".age")

    def verify(self, hid, value):
        """The spool file opens and holds exactly this value. Needs the identity; without it, only the structure is checked."""
        path = self.spool_path(hid)
        if not os.path.exists(path):
            return False
        if self.identity is not None:  # tests and drills hold a scratch keeper key
            return secrets.compare_digest(decrypt(path, self.identity), value.encode("utf-8"))
        if self.keeper_socket and os.path.exists(self.keeper_socket):
            # The keeper's confirmation (plan 4.7; master decision 3 of the turn-03 review, done in turn 07): the keeper
            # opens the spool file with its own key and takes it into its vault before any store is changed. For a
            # value of 20 or more characters it also checks the content (plan 4.9 rule 5 allows a fingerprint there).
            meta = dict(self.meta.get(hid, {}))
            if len(value) >= 20:
                meta["check_sha256"] = hashlib.sha256(value.encode("utf-8")).hexdigest()
            if self.quota_blocked:
                return False  # turn 19: the keeper refused on its quota in this run; asking again only adds lines
            try:
                ok = keeper_client.confirm(hid, path, meta, sock=self.keeper_socket)
                self.counts["keeper_confirmed"] = self.counts.get("keeper_confirmed", 0) + 1
                self.keeper_seen = True
                if ok:
                    self.forget_attempt(hid)
                return ok
            except keeper_client.KeeperError as e:
                self.keeper_seen = True
                if " quota" in str(e):
                    self.quota_blocked = True
                    self.counts["keeper_quota"] = self.counts.get("keeper_quota", 0) + 1
                    return False
                self.counts["keeper_refused"] = self.counts.get("keeper_refused", 0) + 1
                self.forget_attempt(hid)  # a refused value: the next try makes a fresh file
                return False  # the keeper says no: the store is not changed
            except OSError:
                self.counts["keeper_unreachable"] = self.counts.get("keeper_unreachable", 0) + 1
                self.keeper_seen = False
        # No keeper running: the structural check (an age file addressed to exactly the two recipients) is the fallback.
        # turn 19: it stays (both recipients can open the original), but the adoption is listed as UNCONFIRMED and the
        # scrubber has the keeper confirm it once it answers again
        ok = structural_ok(path, self.recipients)
        if ok and self.identity is None and self.keeper_socket:
            self.mark_unconfirmed([hid])
            self.forget_attempt(hid)
            self.counts["unconfirmed_new"] = self.counts.get("unconfirmed_new", 0) + 1
        return ok

    def forget_attempt(self, hid):
        dig = getattr(self, "_digest_of", {}).pop(hid, None)
        if dig:
            att = self._jload(self.attempts_path)
            if att.get(dig) == hid:
                del att[dig]
                self._jsave(self.attempts_path, att)

    def confirm_unconfirmed(self, until, monotonic):
        """Turn 19: ask the keeper to confirm adoptions made without it, oldest first, until `until`. -> counts."""
        u = self._jload(self.unconfirmed_path)
        out = {"confirmed": 0, "refused": 0, "left": len(u)}
        if not u or not self.keeper_socket or not os.path.exists(self.keeper_socket):
            return out
        bad = self._jload(os.path.join(self.spool, "unconfirmable.json"))
        changed = False
        for hid in sorted(u, key=lambda h: (u[h], h)):
            if monotonic() > until or self.quota_blocked:
                break
            path = self.spool_path(hid)
            try:
                keeper_client.confirm(hid, path, {"source": "unconfirmed"}, sock=self.keeper_socket)
                out["confirmed"] += 1
            except keeper_client.KeeperError as e:
                if " quota" in str(e):
                    self.quota_blocked = True
                    break
                bad[hid] = {"since": u[hid], "reason": str(e)[:60]}
                out["refused"] += 1
            except OSError:
                break  # the keeper went away again
            del u[hid]
            changed = True
        if changed:
            self._jsave(self.unconfirmed_path, u)
            if out["refused"]:
                self._jsave(os.path.join(self.spool, "unconfirmable.json"), bad)
        out["left"] = len(u)
        out["unconfirmable"] = len(bad)
        return out

    def adopt_object(self, name, data):
        """An encrypted undo object (an original line or cell). Returns its file name stem."""
        write_spool(self.spool, name + ".age", encrypt(data, self.recipients))
        return name
