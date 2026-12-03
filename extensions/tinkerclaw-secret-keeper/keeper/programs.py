"""Programs (turn 16): one identity per program, each whitelisted one at a time (the architect, 2026-11-28 22:07).

FOR: before this, one client token (`jarvis`) served every consumer, so whoever held it could call every Tier A
     service and the ledger could not say which program made a call. A PROGRAM is a name, a token of its own, the
     services it may use and, for each, a subset of the catalogue's routes with its own daily ceiling. The proxy resolves
     the token to the program and refuses anything outside its list.
WHO CHANGES THE LIST: only the architect, at the Door (a passkey assertion bound to the exact change), or root
     (`keeper-program`, over the socket as uid 0). Jarvis can only ASK (`request_program`), and its reason is shown as
     "The agent says". The same holds for binding a vault value to a service (`attach` from any other uid becomes a
     request).
TOKENS: made here, written once to <program_token_dir>/<name>.token (owner keeper, 0400, plus a read ACL entry for the
     program's uid). programs.json keeps only a sha256 of each token. No page, state, ledger line or answer carries a
     token. Who else can read the file: root (and so the docker group), the keeper user, and EVERY process of the
     program's uid, which today is the agent's own uid 1000 for every program.
HONEST LIMIT: while every program runs as uid 1000, a hijacked agent can read any program's token file and imitate any
     caller evidence (exe, unit, command line). This gives least privilege, a blacklist, ceilings and an audit trail,
     and it stops a stolen token of one script from reaching another service. It is NOT a wall against a hijacked agent
     until programs run as users of their own (runbook step 45). The one fact the agent cannot forge is the uid a
     unix-socket caller runs as (SO_PEERCRED): a program whose uid is not 1000 and that is held to the unix socket is
     the real wall.
CHANGE: program_token_dir and the stores in keeperd.json; the routes come from the catalogue only.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import subprocess
import threading
import time

NAME_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}$")
UNIT_RE = re.compile(r"^[A-Za-z0-9@_.:\-\\]{1,200}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
MAX_DAILY = 1_000_000


def catalogue_routes(s):
    """Every "METHOD pattern" the catalogue allows for one service (the same pattern route_match returns)."""
    if s.get("routes") is not None:
        return ["%s %s" % (r[0], r[1]) for r in s["routes"]]
    return ["%s %s" % (m, p) for m in s.get("methods", []) for p in s.get("paths", [])]


def evidence(pid):
    """What the keeper can see of a unix-socket caller, from /proc. Readable by the keeper user: cgroup, comm and
    cmdline (0444 / 0644, /proc has no hidepid on this Pi). NOT readable: /proc/<pid>/exe (it needs ptrace rights over
    the caller), so the executable is reported as unreadable rather than guessed. Every one of these is chosen by the
    caller's own uid: evidence for the ledger, never proof of identity."""
    out = {"pid": pid}
    try:
        with open("/proc/%d/cgroup" % pid, encoding="utf-8") as f:
            cg = f.read().strip().split("\n")[-1].split("::", 1)[-1]
        out["unit"] = cg.rsplit("/", 1)[-1] or "-"
    except OSError:
        out["unit"] = "?"
    try:
        with open("/proc/%d/comm" % pid, encoding="utf-8") as f:
            out["comm"] = re.sub(r"[^A-Za-z0-9_.+-]", "_", f.read().strip())[:16] or "-"
    except OSError:
        out["comm"] = "?"
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            out["cmd_sha256"] = hashlib.sha256(f.read()).hexdigest()
    except OSError:
        out["cmd_sha256"] = "?"
    try:
        out["exe"] = os.readlink("/proc/%d/exe" % pid)
    except OSError:
        out["exe"] = "unreadable"
    return out


def evidence_text(peer):
    if not peer or peer.get("via") != "unix":
        return "via=tcp"
    return "via=unix uid=%s unit=%s comm=%s cmd=%s exe=%s" % (peer.get("uid"), peer.get("unit"), peer.get("comm"),
                                                             str(peer.get("cmd_sha256"))[:12], peer.get("exe"))


class Programs:
    def __init__(self, keeper):
        self.k, self.cfg = keeper, keeper.cfg
        d = self.cfg["state_dir"]
        self.path = os.path.join(d, "programs.json")
        self.req_path = os.path.join(d, "program-requests.json")
        self.token_dir = self.cfg.get("program_token_dir") or os.path.join(d, "program-tokens")
        self.lock = threading.RLock()
        self._cache = (None, {})

    # ---------------------------------------------------------------- storage
    def _load(self, p):
        try:
            with open(p, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def all(self):
        """programs.json, re-read when its mtime changes (a suspension takes effect on the next call)."""
        try:
            m = os.stat(self.path).st_mtime_ns
        except OSError:
            return {}
        if self._cache[0] != m:
            self._cache = (m, self._load(self.path))
        return self._cache[1]

    def _save(self, obj):
        self.k.vault._save(self.path, obj)
        self._cache = (None, {})

    def ledger(self, *fields):
        self.k.vault.ledger("program", *fields)

    # ---------------------------------------------------------------- the proxy's questions
    def resolve(self, token):
        """-> (name, record) for a program token, else None. Compares sha256 digests in constant time."""
        if not token:
            return None
        digest = hashlib.sha256(token.encode()).hexdigest()
        hit = None
        for name, rec in self.all().items():
            if hmac.compare_digest(rec.get("token_sha256", ""), digest):
                hit = (name, rec)
        return hit

    def allow(self, name, rec, service, method, pat, peer):
        """Raises Refused unless this program may make this call now. -> the program's own daily ceiling."""
        R = self.k.Refused
        if rec.get("status") != "active":
            raise R(403, "program suspended")
        if peer and peer.get("via") == "unix" and peer.get("uid") != rec.get("uid"):
            raise R(403, "program runs as another uid")
        pin = rec.get("pin")
        if pin:
            if not peer or peer.get("via") != "unix":
                raise R(403, "program is held to the unix socket")
            if (pin.get("unit") and pin["unit"] != peer.get("unit")) or \
                    (pin.get("cmd_sha256") and pin["cmd_sha256"] != peer.get("cmd_sha256")):
                raise R(403, "caller does not match the program's pin")
        svc = rec.get("services", {}).get(service)
        if not svc or "%s %s" % (method, pat) not in svc.get("routes", []):
            raise R(403, "outside this program's list")
        return svc.get("daily_max")

    # ---------------------------------------------------------------- what a change may hold
    def normalize(self, services, pin=None):
        """A program's list, checked against the catalogue: every route must be one the catalogue has for that
        service. -> (services, pin) in canonical form. Raises ValueError with a plain reason."""
        if not isinstance(services, dict) or not services:
            raise ValueError("a program needs at least one service")
        out = {}
        for service, spec in sorted(services.items()):
            s = self.k.catalogue.get(service)
            if not s:
                raise ValueError("unknown service %s" % str(service)[:40])
            if not isinstance(spec, dict) or not isinstance(spec.get("routes"), list) or not spec["routes"]:
                raise ValueError("%s: list the routes" % service)
            known = catalogue_routes(s)
            routes = sorted(set(str(r) for r in spec["routes"]))
            bad = [r for r in routes if r not in known]
            if bad:
                raise ValueError("%s: not a catalogue route: %s" % (service, bad[0][:80]))
            dm = spec.get("daily_max")
            if dm is not None and (not isinstance(dm, int) or isinstance(dm, bool) or not 1 <= dm <= MAX_DAILY):
                raise ValueError("%s: daily_max must be a whole number from 1 to %d" % (service, MAX_DAILY))
            out[service] = {"routes": routes, "daily_max": dm}
        if pin is not None:
            if not isinstance(pin, dict) or set(pin) - {"unit", "cmd_sha256"} or not pin:
                raise ValueError("a pin has unit and/or cmd_sha256")
            if pin.get("unit") is not None and not UNIT_RE.match(str(pin["unit"])):
                raise ValueError("bad unit name")
            if pin.get("cmd_sha256") is not None and not HEX64.match(str(pin["cmd_sha256"])):
                raise ValueError("cmd_sha256 must be 64 hex characters")
            pin = {k: str(v) for k, v in sorted(pin.items()) if v is not None}
        return out, pin

    def describe(self, services, pin=None, uid=None):
        """Plain words for the page, from the catalogue: what the program will be able to do."""
        lines = []
        for service, spec in sorted(services.items()):
            s = self.k.catalogue.get(service, {})
            cap = "no daily limit of its own" if spec.get("daily_max") is None else "at most %d calls a day" % spec["daily_max"]
            lines.append("Use your %s account (%s, at %s): %s; %s." % (service, s.get("door_summary") or s.get("_why", "").split(".")[0],
                                                                    s.get("host"), "; ".join(spec["routes"]), cap))
        if uid is not None:
            lines.append("Runs as uid %s." % uid)
        if pin:
            lines.append("Held to the unix socket, caller %s." % ", ".join("%s=%s" % kv for kv in sorted(pin.items())))
        return lines

    # ---------------------------------------------------------------- requests (the agent asks)
    def requests(self):
        return self._load(self.req_path)

    def request(self, kind, fields, reason, cap):
        """A pending request. kind: "program" (name, op, services, pin, uid) or "bind" (handle, service, detector,
        length). -> request id, or None when `cap` requests are already open."""
        from door import new_id  # beside this file
        now = time.time()
        with self.lock:
            reqs = self.requests()
            if sum(1 for r in reqs.values() if r["status"] == "open") >= cap:
                self.ledger("request", kind, "-", "refused", "queue full")
                return None
            rid = new_id()
            while rid in reqs:
                rid = new_id()
            reqs[rid] = dict(fields, kind=kind, reason=reason, status="open", first=now)
            self.k.vault._save(self.req_path, reqs)
        self.ledger("request", kind, rid, fields.get("name") or fields.get("service"), "open")
        return rid

    def close_request(self, rid, status):
        with self.lock:
            reqs = self.requests()
            if rid in reqs:
                reqs[rid].update(status=status, closed=time.time())
                self.k.vault._save(self.req_path, reqs)

    # ---------------------------------------------------------------- the changes (Door act or root)
    def change(self, op, name, by, services=None, pin=None, uid=None):
        """op: add | set | remove | suspend | resume. The caller has already authorised it (passkey or uid 0).
        -> {"ok", "name", "token_file"?}; never a token."""
        if not NAME_RE.match(str(name)):
            raise ValueError("a program name is 2-31 lower-case letters, digits or dashes")
        with self.lock:
            progs = dict(self._load(self.path))
            rec = progs.get(name)
            out = {"ok": True, "name": name}
            if op == "add":
                if rec:
                    raise ValueError("program %s exists: change it, or remove it first" % name)
                if name in getattr(self.k, "tokens", {}).values():
                    raise ValueError("%s is a legacy client name" % name)
                services, pin = self.normalize(services, pin)
                uid = int(uid if uid is not None else self.cfg["allowed_uids"][0])
                token = secrets.token_hex(32)
                out["token_file"] = self._write_token(name, token, uid)
                progs[name] = {"services": services, "pin": pin, "uid": uid, "status": "active", "by": by,
                               "added_at": time.time(), "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
                               "token_file": out["token_file"]}
                del token
            elif not rec:
                raise LookupError("no program %s" % name)
            elif op == "set":
                rec = dict(rec)
                rec["services"], rec["pin"] = self.normalize(services, pin)
                rec.update(changed_at=time.time(), changed_by=by)
                progs[name] = rec
            elif op in ("suspend", "resume"):
                progs[name] = dict(rec, status="suspended" if op == "suspend" else "active", changed_at=time.time(), changed_by=by)
            elif op == "remove":
                del progs[name]
                try:
                    os.remove(os.path.join(self.token_dir, name + ".token"))
                except OSError:
                    pass
            else:
                raise ValueError("unknown change")
            self._save(progs)
        self.ledger(op, name, ",".join(sorted((services or (rec or {}).get("services") or {}))) or "-", by)
        return out

    def _write_token(self, name, token, uid):
        """The token's only plain copy: <token_dir>/<name>.token, owner keeper, mode 0400, read ACL for `uid`."""
        os.makedirs(self.token_dir, mode=0o711, exist_ok=True)
        path = os.path.join(self.token_dir, name + ".token")
        tmp = os.path.join(self.token_dir, ".%s.%s" % (name, secrets.token_hex(4)))
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(token + "\n")
        setfacl = self.cfg.get("setfacl_bin")
        if setfacl and uid != os.getuid():
            r = subprocess.run([setfacl, "-m", "u:%d:r" % uid, tmp], capture_output=True)
            if r.returncode != 0:
                os.remove(tmp)
                raise ValueError("could not give uid %d read access to the token file" % uid)
        os.replace(tmp, path)
        return path

    # ---------------------------------------------------------------- the page and the status
    def public(self):
        """Names, lists, states and plain words. No token and no token hash."""
        out = []
        for name, rec in sorted(self.all().items()):
            out.append({"name": name, "status": rec.get("status"), "uid": rec.get("uid"), "services": rec.get("services"),
                        "pin": rec.get("pin"), "token_file": rec.get("token_file"), "added_at": rec.get("added_at"),
                        "by": rec.get("by"), "what": self.describe(rec.get("services") or {}, rec.get("pin"), rec.get("uid"))})
        return out
