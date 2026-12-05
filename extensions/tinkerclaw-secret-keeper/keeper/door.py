#!/usr/bin/env python3
"""The Door (plan 4.4, turn 10): the architect approves the use of a Tier B key with a passkey. The keeper's own page.

FOR: Tier B services (and later Tier B ssh keys) are refused unless a GRANT exists. Jarvis can ask (a pending request,
     made by the proxy on a refused call or by the socket op `request_grant`); only the architect can answer, on this page,
     with a fresh WebAuthn assertion from an enrolled passkey (phone passkey or hardware key).
WHY ITS OWN PAGE: the gateway serves Tinker, so a hijacked Jarvis could draw a fake box there. The Door is served by
     keeperd on its own loopback port; `tailscale serve` (root) puts HTTPS in front of it on the tailnet name.
THE GATE IS THE ASSERTION, NOT THE NETWORK. Jarvis (uid globalcaos) can reach the port. What it cannot do:
     - get an assertion the Door accepts from a page on another origin (Tinker on :8443 shares the RP ID, but the
       browser signs the origin and the Door wants this exact one);
     - reuse one (each challenge is single use, 120 s);
     - make an approval mean something else (the challenge is sha256 over a nonce and the exact act: request id, the
       choice, the end time; the authenticator signs the challenge, so the signed act is the act carried out);
     - enrol its own passkey (the first one needs a root-issued one-time address; later ones need an assertion).
HONEST LIMIT: root on this Pi, and the docker group, can edit grants.json or this code. Same limit as the vault.
     Losing every passkey: root starts enrolment again (`door.py enrol-start`), the same root limit.
THE REGISTRY (turn 25, keeper/registry_door.py): `/registry` and the routes under /api/registry/ on this same origin,
opened with the machine owner's password, not with a passkey. /api/state carries no card, only the times of lock-outs.
MOVING: on its own board only rp_id/origin change; passkeys are bound to the RP ID, so they are enrolled again.

Files (state_dir, keeper only): grants.json, pending.json, passkeys.json, door-enrol.json.
CLI (as the keeper user): door.py enrol-start --config /etc/keeper/keeperd.json   -> prints a one-time address (10 min)
"""
import argparse
import hashlib
import hmac
import http.server
import json
import os
import re
import secrets
import socketserver
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import owned  # noqa: E402
import registry_door  # noqa: E402
import webauthn  # noqa: E402
from webauthn import WebAuthnError, b64u, unb64u  # noqa: E402

ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
PREFIX = b"keeper-door-v1\0"
CHALLENGE_SECONDS = 120
ENROL_SECONDS = 600
ONCE_CEILING_HOURS = 24  # a "once" grant nobody used still ends
SSH_ONCE_SECONDS = 600  # turn 12: "once" for an SSH key = the key stays in the agent 10 minutes
MAX_HOURS = 24 * 90
CTRL = re.compile(r"[\x00-\x1f\x7f]")
MAX_CHALLENGES = 64  # turn 14: live challenges kept at once (anyone on the tailnet can ask for one)


def clean_reason(text):
    """The agent's reason as plain visible text: control characters become spaces, and Unicode format characters
    (bidi overrides and isolates, zero-width joiners, BOM) are removed, so the reason cannot reorder or hide text on
    the page (turn 14, attack review). At most 300 characters."""
    import unicodedata
    out = "".join(c for c in CTRL.sub(" ", str(text)) if unicodedata.category(c) != "Cf")
    return out[:300] or None


def new_id():
    return "".join(secrets.choice(ALPHABET) for _ in range(8))


def canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"))


class DoorRefused(Exception):
    def __init__(self, status, reason):
        super().__init__(reason)
        self.status, self.reason = status, reason


class Door:
    Refused = DoorRefused  # for keeper/registry_door.py
    canon = staticmethod(canon)

    def __init__(self, keeper, clock=time.time):
        self.k, self.cfg, self.clock = keeper, keeper.cfg, clock
        # turn 25; the root CLI (enrol-start) builds a Door with no registry
        self.registry = registry_door.RegistryDoor(self) if getattr(keeper, "registry", None) else None
        d = self.cfg["state_dir"]
        self.paths = {n: os.path.join(d, n + ".json") for n in ("grants", "pending", "passkeys", "door-enrol")}
        self.lock = threading.RLock()
        self.challenges = {}  # b64u(challenge) -> {"nonce", "bound", "expires", "kind"}
        self.http = None
        self.port = None

    # ---------------------------------------------------------------- storage
    def load(self, name):
        try:
            with open(self.paths[name], encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def save(self, name, obj):
        self.k.vault._save(self.paths[name], obj)

    def ledger(self, *fields):
        self.k.vault.ledger("door", *fields)

    @property
    def origin(self):
        return self.cfg["door_origin"]

    # ---------------------------------------------------------------- grants (called by the proxy)
    def grant_state(self, g, now):
        if g.get("revoked"):
            return "revoked"
        if g.get("used"):
            return "used"
        if g.get("ends") is not None and now >= g["ends"]:
            return "expired"
        return "active"

    def authorize(self, client, service, method, pat):
        """-> grant id when an active grant covers this call; else records a pending request and raises Refused."""
        action = "%s %s" % (method, pat)
        now = self.clock()
        with self.lock:
            grants = self.load("grants")
            for gid, g in sorted(grants.items()):
                if g["client"] == client and g["service"] == service and g["action"] in ("*", action) \
                        and self.grant_state(g, now) == "active":
                    if g["duration"] == "once":
                        g["used"] = now
                    g["calls"] = g.get("calls", 0) + 1
                    self.save("grants", grants)
                    self.ledger("use", gid, client, service, action)
                    return gid
            rid = self._pend(client, service, action, None, now)
        raise self.k.Refused(403, "tier B: no grant", extra={"request": rid, "door": self.origin})

    def _pend(self, client, service, action, reason, now):
        pending = self.load("pending")
        for rid, p in pending.items():
            if p["status"] == "open" and (p["client"], p["service"], p["action"]) == (client, service, action):
                p["count"] += 1
                p["last"] = now
                if reason:
                    p["reason"] = reason
                self.save("pending", pending)
                return rid
        if sum(1 for p in pending.values() if p["status"] == "open" and p["client"] == client) >= self.cfg["door_pending_cap"]:
            self.ledger("request", "-", client, service, action, "refused", "queue full")
            return None
        rid = new_id()
        while rid in pending:
            rid = new_id()
        pending[rid] = {"client": client, "service": service, "action": action, "count": 1, "first": now, "last": now,
                        "reason": reason, "status": "open"}
        self.save("pending", pending)
        self.ledger("request", rid, client, service, action, "open")
        return rid

    def _ssh_request(self, service, req):
        """`ssh:<key>`: a Tier B key from the catalogue's ssh_keys, for a subset of its hosts. -> the action text."""
        name = service[4:]
        spec = self.k.ssh_keys.get(name)
        if not spec or spec.get("tier") == "A":
            raise self.k.Refused(400, "not a Tier B ssh key")
        hosts = req.get("hosts") or spec.get("hosts", [])
        if not isinstance(hosts, list) or not hosts or any(h not in spec.get("hosts", []) for h in hosts):
            raise self.k.Refused(403, "outside this key's hosts")
        return "hosts " + ",".join(sorted(set(str(h) for h in hosts)))

    def reload_ssh(self):
        """After a keeper restart: every active ssh grant is loaded again with the time it has left."""
        if self.k.ssh is None:
            return
        now = self.clock()
        for gid, g in sorted(self.load("grants").items()):
            if g["service"].startswith("ssh:") and self.grant_state(g, now) == "active":
                why = self.k.ssh.load_granted(g["service"][4:], g["action"][6:].split(","), int(g["ends"] - now))
                self.ledger("ssh-reload", gid, g["service"], why or "ok")

    def request_grant(self, req):
        """Socket op: Jarvis asks before the first call. The reason is Jarvis's text, shown as such."""
        service = str(req.get("service", ""))
        client = str(req.get("client", "jarvis"))
        if service.startswith("ssh:"):
            if client not in self.k.tokens.values():
                raise self.k.Refused(400, "unknown client")
            action = self._ssh_request(service, req)
            reason = clean_reason(req.get("reason", ""))
            with self.lock:
                rid = self._pend(client, service, action, reason, self.clock())
            if rid is None:
                raise self.k.Refused(429, "too many open requests")
            return {"ok": True, "request": rid, "door": self.origin}
        s = self.k.catalogue.get(service)
        if not s or s.get("tier") == "A":
            raise self.k.Refused(400, "not a Tier B service")
        if client not in self.k.tokens.values():
            raise self.k.Refused(400, "unknown client")
        method, path = req.get("method"), req.get("path")
        if method or path:
            try:
                pat, _ = self.k.route_match(str(method), str(path or ""), s)
            except self.k.Refused:
                raise self.k.Refused(403, "outside this service's catalogue")
            action = "%s %s" % (method, pat)
        else:
            action = "*"
        reason = clean_reason(req.get("reason", ""))
        with self.lock:
            rid = self._pend(client, service, action, reason, self.clock())
        if rid is None:
            raise self.k.Refused(429, "too many open requests")
        return {"ok": True, "request": rid, "door": self.origin}

    # ---------------------------------------------------------------- the acts
    def _act_from(self, body, now):
        """Validate an act the page wants to perform and fill in its end time. -> canonical act dict."""
        act = body.get("act")
        if act == "approve":
            rid, choice = str(body.get("request", "")), body.get("choice")
            p = self.load("pending").get(rid)
            if not p or p["status"] != "open":
                raise DoorRefused(404, "no such open request")
            ssh = p["service"].startswith("ssh:")
            if ssh and choice == "forever":
                raise DoorRefused(400, "an SSH key is granted for a time, never until revoked")
            if choice == "once":
                ends = int(now) + (int(self.cfg.get("door_ssh_once_seconds", SSH_ONCE_SECONDS)) if ssh else ONCE_CEILING_HOURS * 3600)
            elif choice == "hours":
                h = body.get("hours")
                if not isinstance(h, int) or not 1 <= h <= MAX_HOURS:
                    raise DoorRefused(400, "hours out of range")
                ends = int(now) + h * 3600
            elif choice == "forever":
                ends = None
            else:
                raise DoorRefused(400, "unknown choice")
            out = {"act": "approve", "request": rid, "choice": choice, "ends": ends}
            if choice == "hours":
                out["hours"] = body["hours"]
            return out
        if act == "deny":
            rid = str(body.get("request", ""))
            p = self.load("pending").get(rid)
            if not p or p["status"] != "open":
                raise DoorRefused(404, "no such open request")
            return {"act": "deny", "request": rid}
        if act == "revoke":
            gid = str(body.get("grant", ""))
            if gid not in self.load("grants"):
                raise DoorRefused(404, "no such grant")
            return {"act": "revoke", "grant": gid}
        if act == "add_passkey":
            return {"act": "add_passkey"}
        if act == "ack_scrubber":
            # turn 13: the exact alarms the page showed and the heartbeat it showed are signed; an alarm that opens, or
            # a heartbeat that arrives, after the page was drawn is not covered by this tap
            hb = getattr(self.k, "heartbeat", None)
            if hb is None:
                raise DoorRefused(409, "the keeper is not watching the scrubber")
            alarms = hb.public()["open"]
            if not alarms:
                raise DoorRefused(400, "no alarm to acknowledge")
            return {"act": "ack_scrubber", "alarms": alarms, "last": hb.last_received()}
        if act in ("request_approve", "request_deny"):
            # turn 16: a program request or a bind request. Everything the change will do is signed: the program, its
            # services, routes, ceilings, pin and uid, or the handle and the service; an edit after the challenge fails
            rid = str(body.get("request", ""))
            r = self.k.programs.requests().get(rid)
            if not r or r["status"] != "open":
                raise DoorRefused(404, "no such open request")
            out = {"act": act, "request": rid, "kind": r["kind"]}
            keys = ("op", "name", "services", "pin", "uid") if r["kind"] == "program" else ("handle", "service")
            out["change"] = {k: r.get(k) for k in keys}
            return out
        if act in ("program_remove", "program_suspend", "program_resume"):
            name = str(body.get("name", ""))
            rec = self.k.programs.all().get(name)
            if not rec:
                raise DoorRefused(404, "no such program")
            return {"act": act, "name": name, "services": rec.get("services")}
        if act == "owned_add":
            # turn 24: the owner keeps a value. The act carries the value's sha256, not the value: the challenge and
            # the challenge store never hold it; the value travels once, beside the signed act, in /api/act
            name, note = body.get("name"), body.get("note") or ""
            try:
                owned.Owned.check_name(name, note)
            except owned.OwnedError as e:
                raise DoorRefused(e.status, e.reason)
            if self.k.owned.find(name)[0]:
                raise DoorRefused(409, "that name is taken")
            vh = str(body.get("value_sha256", ""))
            if not re.fullmatch(r"[0-9a-f]{64}", vh):
                raise DoorRefused(400, "no value hash")
            return {"act": "owned_add", "name": name, "note": note, "value_sha256": vh}
        if act == "reveal":
            name, rid = str(body.get("name", "")), body.get("request")
            if not self.k.owned.find(name)[0]:
                raise DoorRefused(404, "no such entry")
            if rid is not None:
                r = self.k.owned.requests().get(str(rid))
                if not r or r["status"] != "open" or r["name"] != name:
                    raise DoorRefused(404, "no such open request for that entry")
            return {"act": "reveal", "name": name, "request": str(rid) if rid is not None else None}
        if act == "reveal_refuse":
            rid = str(body.get("request", ""))
            r = self.k.owned.requests().get(rid)
            if not r or r["status"] != "open":
                raise DoorRefused(404, "no such open request")
            return {"act": "reveal_refuse", "request": rid, "name": r["name"]}
        if act == "remove_passkey":
            short = str(body.get("passkey", ""))
            match = [k for k in self.load("passkeys") if k[:12] == short]
            if len(match) != 1:
                raise DoorRefused(404, "no such passkey")
            if len(self.load("passkeys")) < 2:
                raise DoorRefused(409, "the last passkey cannot be removed: enrol another first")
            return {"act": "remove_passkey", "passkey": match[0]}
        raise DoorRefused(400, "unknown act")

    def _issue(self, kind, bound, now):
        nonce = secrets.token_bytes(16)
        ch = hashlib.sha256(PREFIX + nonce + bound.encode()).digest()
        with self.lock:
            self.challenges = {c: v for c, v in self.challenges.items() if v["expires"] > now}
            while len(self.challenges) >= MAX_CHALLENGES:  # the oldest goes first (dicts keep insertion order)
                del self.challenges[next(iter(self.challenges))]
            self.challenges[b64u(ch)] = {"nonce": nonce, "bound": bound, "expires": now + CHALLENGE_SECONDS, "kind": kind}
        return ch

    def _take(self, cred, kind, bound, now):
        """Find the challenge the authenticator signed, use it up, and check it was issued for exactly `bound`."""
        try:
            cd = json.loads(unb64u(cred.get("clientDataJSON", "")))
            key = str(cd.get("challenge", ""))
        except (ValueError, WebAuthnError, AttributeError):
            raise DoorRefused(400, "bad client data")
        with self.lock:
            entry = self.challenges.pop(key, None)  # single use, even when a later check fails
        if not entry or entry["kind"] != kind:
            raise DoorRefused(403, "unknown or used challenge")
        if now > entry["expires"]:
            raise DoorRefused(403, "challenge expired")
        expected = hashlib.sha256(PREFIX + entry["nonce"] + bound.encode()).digest()
        if not hmac.compare_digest(b64u(expected), key):
            raise DoorRefused(403, "the act changed after the challenge")
        return expected

    def challenge(self, body):
        now = self.clock()
        act = self._act_from(body, now)
        passkeys = self.load("passkeys")
        if not passkeys:
            raise DoorRefused(409, "no passkey enrolled")
        ch = self._issue("act", canon(act), now)
        return {"act": act, "challenge": b64u(ch), "rpId": self.cfg["door_rp_id"], "timeout": CHALLENGE_SECONDS * 1000,
                "allow": sorted(passkeys)}

    def perform(self, body):
        now = self.clock()
        act, cred = body.get("act"), body.get("credential") or {}
        if not isinstance(act, dict) or not isinstance(cred, dict):
            raise DoorRefused(400, "bad request")
        pkid = self.verify_tap(cred, "act", canon(act), act.get("act"))
        with self.lock:
            return self._apply(act, pkid, now, value=body.get("value"))

    def verify_tap(self, cred, kind, bound, name):
        """A fresh assertion of an enrolled passkey over exactly `bound` (challenge of this `kind`) -> its id."""
        now = self.clock()
        ch = self._take(cred, kind, bound, now)
        passkeys = self.load("passkeys")
        pk = passkeys.get(str(cred.get("id", "")))
        if not pk:
            self.ledger("act", name, "-", "refused", "unknown passkey")
            raise DoorRefused(403, "unknown passkey")
        try:
            counter = webauthn.verify_assertion(cred, pk, ch, self.cfg["door_rp_id"], self.origin)
        except WebAuthnError as e:
            self.ledger("act", name, pk["id"][:12], "refused", str(e))
            raise DoorRefused(403, "assertion refused: %s" % e)
        with self.lock:
            passkeys = self.load("passkeys")
            passkeys[pk["id"]]["counter"] = counter
            passkeys[pk["id"]]["last_used"] = now
            self.save("passkeys", passkeys)
        return pk["id"]

    def _apply(self, act, pkid, now, value=None):
        who = pkid[:12]
        if act["act"] == "owned_add":
            v = value if isinstance(value, str) else ""
            if not hmac.compare_digest(hashlib.sha256(v.encode("utf-8")).hexdigest(), act["value_sha256"]):
                raise DoorRefused(400, "the value is not the one the tap signed")
            try:
                out = self.k.owned.add_value(act["name"], act["note"], v, "passkey:" + who)
            except owned.OwnedError as e:
                raise DoorRefused(e.status, e.reason)
            return {"ok": True, "name": out["name"], "length": out["length"]}
        if act["act"] == "reveal":
            # the value goes into THIS answer only: to the browser that sent this verified assertion; never stored
            try:
                v = self.k.owned.reveal(act["name"], "passkey:" + who, request=act["request"])
            except owned.OwnedError as e:
                raise DoorRefused(e.status, e.reason)
            return {"ok": True, "name": act["name"], "value": v, "seconds": owned.REVEAL_SECONDS}
        if act["act"] == "reveal_refuse":
            try:
                self.k.owned.refuse(act["request"], "passkey:" + who)
            except owned.OwnedError as e:
                raise DoorRefused(e.status, e.reason)
            return {"ok": True}
        if act["act"] == "approve":
            pending = self.load("pending")
            p = pending.get(act["request"])
            if not p or p["status"] != "open":
                raise DoorRefused(409, "the request is no longer open")
            if p["service"].startswith("ssh:"):
                # load first: a grant that could not be loaded is never written
                if self.k.ssh is None:
                    raise DoorRefused(409, "the ssh verb is off")
                why = self.k.ssh.load_granted(p["service"][4:], p["action"][6:].split(","), int(act["ends"] - now))
                if why:
                    raise DoorRefused(409, "the key was not loaded: %s" % why)
            grants = self.load("grants")
            gid = new_id()
            while gid in grants:
                gid = new_id()
            grants[gid] = {"client": p["client"], "service": p["service"], "action": p["action"], "duration": act["choice"],
                           "hours": act.get("hours"), "ends": act["ends"], "approved_by": who, "approved_at": now,
                           "request": act["request"], "calls": 0}
            self.save("grants", grants)
            p.update(status="approved", grant=gid, closed=now)
            self.save("pending", pending)
            self.ledger("approve", act["request"], gid, p["service"], p["action"], act["choice"], who)
            return {"ok": True, "grant": gid}
        if act["act"] == "deny":
            pending = self.load("pending")
            p = pending.get(act["request"])
            if not p or p["status"] != "open":
                raise DoorRefused(409, "the request is no longer open")
            p.update(status="denied", closed=now)
            self.save("pending", pending)
            self.ledger("deny", act["request"], p["service"], who)
            return {"ok": True}
        if act["act"] == "revoke":
            grants = self.load("grants")
            grants[act["grant"]]["revoked"] = now
            self.save("grants", grants)
            if grants[act["grant"]]["service"].startswith("ssh:") and self.k.ssh is not None:
                self.k.ssh.unload(grants[act["grant"]]["service"][4:])
            self.ledger("revoke", act["grant"], who)
            return {"ok": True}
        if act["act"] == "add_passkey":
            token = self.enrol_token(now, "passkey:" + who)
            return {"ok": True, "enrol": "%s/enrol#t=%s" % (self.origin, token)}
        if act["act"] == "ack_scrubber":
            hb = self.k.heartbeat
            try:  # the heartbeat judges on its own clock, never the Door's
                out = hb.ack("passkey:" + who, hb.clock(), only=act["alarms"], expect_last=act["last"])
            except self.k.Refused as e:
                raise DoorRefused(e.status, e.reason)
            self.ledger("ack-scrubber", ",".join(out["closed"]) or "-", who)
            return {"ok": True, "closed": out["closed"], "still_open": out["still_open"]}
        if act["act"] in ("request_approve", "request_deny"):
            try:
                out = self.k.decide_request(act["request"], "approve" if act["act"] == "request_approve" else "deny",
                                            "passkey:" + who, expect=act["change"])
            except (LookupError, ValueError) as e:
                raise DoorRefused(409, str(e))
            except self.k.Refused as e:
                raise DoorRefused(e.status, e.reason)
            self.ledger(act["act"], act["request"], act["kind"], who)
            return {k: v for k, v in out.items() if k in ("ok", "name", "service", "token_file")}
        if act["act"] in ("program_remove", "program_suspend", "program_resume"):
            try:
                out = self.k.programs.change(act["act"][8:], act["name"], "passkey:" + who)
            except (LookupError, ValueError) as e:
                raise DoorRefused(409, str(e))
            self.ledger(act["act"], act["name"], who)
            return {"ok": True, "name": out["name"]}
        if act["act"] == "remove_passkey":
            if act["passkey"] == pkid:
                raise DoorRefused(403, "a passkey is removed with ANOTHER passkey")
            passkeys = self.load("passkeys")
            if act["passkey"] not in passkeys:
                raise DoorRefused(409, "the passkey is already gone")
            if len(passkeys) < 2:
                raise DoorRefused(409, "the last passkey cannot be removed: enrol another first")
            del passkeys[act["passkey"]]
            self.save("passkeys", passkeys)
            self.ledger("passkey-removed", act["passkey"][:12], who)
            return {"ok": True}
        raise DoorRefused(400, "unknown act")

    # ---------------------------------------------------------------- enrolment
    def enrol_token(self, now, by):
        token = b64u(secrets.token_bytes(24))
        with self.lock:
            e = self.load("door-enrol")
            e = {h: v for h, v in e.items() if v["expires"] > now and not v.get("used")}
            e[hashlib.sha256(token.encode()).hexdigest()] = {"expires": now + ENROL_SECONDS, "by": by}
            self.save("door-enrol", e)
        self.ledger("enrol-start", by)
        return token

    def _token(self, token, now):
        h = hashlib.sha256(str(token).encode()).hexdigest()
        e = self.load("door-enrol").get(h)
        if not e or e.get("used"):
            raise DoorRefused(403, "unknown or used enrolment address")
        if now > e["expires"]:
            raise DoorRefused(403, "enrolment address expired")
        return h

    def enrol_options(self, body):
        now = self.clock()
        h = self._token(body.get("token"), now)
        ch = self._issue("enrol", "enrol:" + h, now)
        return {"challenge": b64u(ch), "rp": {"id": self.cfg["door_rp_id"], "name": "Secret Keeper"},
                "user": {"id": b64u(hashlib.sha256(b"keeper-door-owner").digest()[:16]), "name": "owner", "displayName": "Keeper owner"},
                "alg": [-7, -8, -257], "timeout": CHALLENGE_SECONDS * 1000, "exclude": sorted(self.load("passkeys"))}

    def enrol_finish(self, body):
        now = self.clock()
        h = self._token(body.get("token"), now)
        cred = body.get("credential") or {}
        ch = self._take(cred, "enrol", "enrol:" + h, now)
        try:
            rec = webauthn.verify_registration(cred, ch, self.cfg["door_rp_id"], self.origin)
        except WebAuthnError as e:
            self.ledger("enrol", "-", "refused", str(e))
            raise DoorRefused(403, "registration refused: %s" % e)
        name = CTRL.sub(" ", str(body.get("name", "passkey")))[:40] or "passkey"
        with self.lock:
            e = self.load("door-enrol")
            if e.get(h, {}).get("used"):
                raise DoorRefused(403, "unknown or used enrolment address")
            e[h]["used"] = now
            self.save("door-enrol", e)
            passkeys = self.load("passkeys")
            if rec["id"] in passkeys:
                raise DoorRefused(409, "this passkey is already enrolled")
            rec.update(name=name, added=now, by=e[h]["by"])
            passkeys[rec["id"]] = rec
            self.save("passkeys", passkeys)
        self.ledger("enrol", rec["id"][:12], rec["alg"], e[h]["by"], "ok")
        return {"ok": True, "passkey": rec["id"][:12], "alg": rec["alg"]}

    # ---------------------------------------------------------------- what the page shows (the keeper's own words)
    def state(self):
        now = self.clock()
        idx, binds = self.k.vault.index(), self.k.vault.bindings()

        def facts(service):
            if service.startswith("ssh:"):
                k = self.k.ssh_keys.get(service[4:], {})
                return {"service": service, "tier": k.get("tier"), "host": ", ".join(k.get("hosts", [])),
                        "methods": ["ssh login"], "paths": k.get("hosts", []),
                        "what": "This key opens: %s. %s" % (", ".join(k.get("hosts", [])) or "no host", k.get("_why", "")),
                        "key_name": service[4:]}
            s = self.k.catalogue.get(service, {})
            e = idx.get(binds.get(service, ""), {})
            return {"service": service, "tier": s.get("tier"), "host": s.get("host"),
                    "methods": s.get("methods") if s.get("routes") is None else ["(per route)"],
                    "paths": s.get("paths") if s.get("routes") is None else ["%s %s" % (r[0], r[1]) for r in s["routes"]],
                    "what": s.get("door_summary") or s.get("_why", ""), "key_name": e.get("env_name") or "(none bound)"}

        pending = [dict(p, id=rid, facts=facts(p["service"])) for rid, p in self.load("pending").items() if p["status"] == "open"]
        grants = [dict(g, id=gid, state=self.grant_state(g, now), facts=facts(g["service"])) for gid, g in self.load("grants").items()]
        passkeys = [{"id": k[:12], "name": v.get("name"), "alg": v.get("alg"), "added": v.get("added")} for k, v in self.load("passkeys").items()]
        P = self.k.programs
        reqs = []
        for rid, r in sorted(P.requests().items(), key=lambda kv: -kv[1]["first"]):
            if r["status"] != "open":
                continue
            if r["kind"] == "program":
                what = ["%s the program %s, which will be able to:" % ("Create" if r["op"] == "add" else "Change the list of", r["name"])]
                what += P.describe(r["services"], r.get("pin"), r.get("uid"))
            else:
                s = self.k.catalogue.get(r["service"], {})
                what = ["Bind a vault value to %s (%s): the value found by detector %s, %d characters long." % (r["service"], s.get("host"), r["detector"], r["length"]),
                        "Format check for %s: %s." % (r["service"], "passes" if r["format_ok"] else "FAILS"),
                        "It replaces the value bound now." if r["replaces"] else "Nothing is bound to %s now." % r["service"]]
            reqs.append({"id": rid, "kind": r["kind"], "first": r["first"], "reason": r.get("reason"), "what": what,
                         "name": r.get("name"), "service": r.get("service")})
        return {"now": now, "pending": sorted(pending, key=lambda x: -x["last"]), "grants": sorted(grants, key=lambda x: -x["approved_at"]),
                "passkeys": passkeys, "programs": P.public(), "program_requests": reqs,
                "scrubber": self.k.heartbeat.public() if getattr(self.k, "heartbeat", None) else None,
                "owned": self.k.owned.public() if getattr(self.k, "owned", None) else None,
                "registry": self.registry.alarm() if self.registry else None}  # lock-out times only, never a card

    def summary(self):
        st = self.state()
        return {"pending": len(st["pending"]), "grants_active": sum(1 for g in st["grants"] if g["state"] == "active"),
                "passkeys": len(st["passkeys"]), "url": self.origin}

    # ---------------------------------------------------------------- the HTTP server
    def start(self):
        door = self
        page = door_page()
        rpage = registry_door.page(self.origin, STYLE) if self.registry else None

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            server_version = "keeper-door"

            def log_message(self, *a):
                pass

            def send(self, code, body, ctype="application/json", csp=None, extra=()):
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Referrer-Policy", "no-referrer")
                if ctype.startswith("text/html"):
                    self.send_header("Content-Security-Policy", csp or page["csp"])
                    self.send_header("X-Frame-Options", "DENY")
                for name, value in extra:
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                path = self.path.split("?", 1)[0]
                if path in ("/", "/enrol"):
                    return self.send(200, page["html"], "text/html; charset=utf-8")
                if path == "/api/state":
                    return self.send(200, door.state())
                if path == "/registry" and rpage:
                    return self.send(200, rpage["html"], "text/html; charset=utf-8", csp=rpage["csp"])
                return self.send(404, {"error": "not found"})

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                if n <= 0 or n > 65536 or not (self.headers.get("Content-Type") or "").startswith("application/json"):
                    return self.send(400, {"error": "bad request"})
                try:
                    body = json.loads(self.rfile.read(n))
                    if not isinstance(body, dict):
                        raise ValueError
                    if self.path.startswith("/api/registry/") and door.registry:
                        code, out, extra = door.registry.handle(self.path[len("/api/registry/"):], body, self.headers)
                        return self.send(code, out, extra=extra)
                    route = {"/api/challenge": door.challenge, "/api/act": door.perform,
                             "/api/enrol/options": door.enrol_options, "/api/enrol/finish": door.enrol_finish}.get(self.path)
                    if not route:
                        return self.send(404, {"error": "not found"})
                    return self.send(200, route(body))
                except DoorRefused as e:
                    return self.send(e.status, {"error": e.reason})
                except (ValueError, KeyError, TypeError):
                    return self.send(400, {"error": "bad request"})
                except (OSError, door.k.Refused):  # never a traceback beside a request that may carry a password
                    return self.send(500, {"error": "the keeper could not do it"})

        class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        self.http = S((self.cfg["door_host"], self.cfg["door_port"]), H)
        self.port = self.http.server_address[1]
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        return self

    def stop(self):
        if self.http:
            self.http.shutdown()
            self.http.server_close()


# ---------------------------------------------------------------- the page (self-contained, strict CSP)
STYLE = """body{font:15px/1.45 Georgia,serif;background:#f6efe0;color:#3b2a14;margin:0;padding:16px;max-width:760px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:18px 0 6px}.card{border:2px solid #8a6a3b;border-radius:10px;padding:10px 12px;margin:8px 0;background:#fffaf0}
.k{color:#7a5a2b;font-size:13px}.agent{border-left:3px solid #b0453a;padding-left:8px;margin:6px 0;font-style:italic}
button{font:inherit;margin:4px 6px 0 0;padding:6px 10px;border-radius:8px;border:1px solid #8a6a3b;background:#efe2c6}
.msg{min-height:20px;margin:8px 0;font-weight:bold}code{font-size:13px}
.val{font:16px monospace;white-space:pre-wrap;word-break:break-all;background:#fff;border:1px solid #8a6a3b;padding:8px}input{font:inherit;margin:2px 4px 2px 0}"""

SCRIPT = r"""
const $=(t,txt,cls)=>{const e=document.createElement(t);if(txt!==undefined)e.textContent=txt;if(cls)e.className=cls;return e};
const b64u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),c=>c.charCodeAt(0));
const msg=t=>{document.getElementById('msg').textContent=t};
const post=async(p,b)=>{const r=await fetch(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j};
const when=t=>t?new Date(t*1000).toLocaleString():'until revoked';
let shown=null;
function hide(){const R=document.getElementById('reveal');R.replaceChildren();R.hidden=true;
  if(shown){clearTimeout(shown.t);clearInterval(shown.i);if(shown.copied&&navigator.clipboard)navigator.clipboard.writeText('').catch(()=>{});shown=null}}
function show(name,value,seconds){hide();const R=document.getElementById('reveal');R.hidden=false;
  const c=$('div',undefined,'card');c.append($('div',name,'k'));const v=$('pre',value);v.className='val';c.append(v);
  const left=$('div','','k');let n=seconds;left.textContent='Hidden in '+n+' s.';
  const cp=$('button','Copy');cp.onclick=()=>{navigator.clipboard.writeText(value).then(()=>{shown.copied=true;msg('Copied. The keeper empties the clipboard when this hides.')},e=>msg('Not copied: '+e.message))};
  const hd=$('button','Hide now');hd.onclick=hide;c.append(left,cp,hd);R.append(c);
  shown={copied:false,t:setTimeout(hide,seconds*1000),i:setInterval(()=>{n-=1;left.textContent='Hidden in '+n+' s.'},1000)};
  document.addEventListener('visibilitychange',()=>{if(document.hidden)hide()},{once:true})}
async function sha256hex(t){const d=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(t));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,'0')).join('')}
async function keep(){const n=document.getElementById('kname'),o=document.getElementById('knote'),v=document.getElementById('kvalue');
  const value=v.value;if(!n.value||!value){msg('A name and a value are needed.');return}
  const h=await sha256hex(value);v.value='';
  await act({act:'owned_add',name:n.value,note:o.value,value_sha256:h},'keep '+n.value,{value:value});n.value='';o.value=''}
async function act(body,label,side){
  try{msg('Asking your passkey: '+label);
    const c=await post('/api/challenge',body);
    const a=await navigator.credentials.get({publicKey:{challenge:unb(c.challenge),rpId:c.rpId,timeout:c.timeout,userVerification:'required',allowCredentials:c.allow.map(id=>({type:'public-key',id:unb(id)}))}});
    const r=a.response;
    const out=await post('/api/act',Object.assign({act:c.act,credential:{id:b64u(a.rawId),clientDataJSON:b64u(r.clientDataJSON),authenticatorData:b64u(r.authenticatorData),signature:b64u(r.signature)}},side||{}));
    if(out.enrol){location.href=out.enrol;return}
    if(out.value!==undefined){show(out.name,out.value,out.seconds);msg('Shown: '+out.name);load();return}
    msg('Done: '+label);load();
  }catch(e){msg('Not done: '+e.message)}}
function facts(card,f){
  card.append($('div',f.service+' (tier '+f.tier+') at '+f.host,'k'));
  card.append($('div','Key: '+f.key_name,'k'));
  card.append($('div','Allowed calls: '+(f.methods||[]).join(', ')+' on '+(f.paths||[]).join('  '),'k'));
  if(f.what)card.append($('div','Keeper note: '+f.what,'k'))}
async function load(){
  const s=await (await fetch('/api/state')).json();
  const W=document.getElementById('watch'),w=s.scrubber;
  if(!w)W.replaceChildren($('p','The keeper is not watching the scrubber.'));
  else if(w.alarm){const c=$('div','Scrubber alarm: '+w.open.join(', ')+'. Still true: '+(w.active.join(', ')||'none')+'. Last heartbeat '+(w.last_heartbeat||'never')+'.','card agent');
    const b=$('button','Acknowledge');b.onclick=()=>act({act:'ack_scrubber'},'acknowledge the scrubber alarm');c.append(b);W.replaceChildren(c)}
  else W.replaceChildren($('p','Scrubber: no alarm. Last heartbeat '+(w.last_heartbeat||'never')+'.','k'));
  if(s.registry)W.append($('div','Registry: wrong passwords locked it '+s.registry.locks_today+' time(s) in the last day, last at '+when(s.registry.last)+'.','card agent'));
  const P=document.getElementById('pending'),G=document.getElementById('grants'),K=document.getElementById('keys');
  P.replaceChildren();G.replaceChildren();K.replaceChildren();
  if(!s.pending.length)P.append($('p','Nothing waits.'));
  for(const p of s.pending){const c=$('div',undefined,'card');
    c.append($('div','Request '+p.id+' from '+p.client+': '+p.action));facts(c,p.facts);
    c.append($('div','Asked '+p.count+' time(s), first '+when(p.first)+', last '+when(p.last),'k'));
    if(p.reason)c.append($('div','The agent says: '+p.reason,'agent'));
    const h=$('input');h.type='number';h.min='1';h.max='2160';h.value='8';h.style.width='60px';
    const b1=$('button','Approve once');b1.onclick=()=>act({act:'approve',request:p.id,choice:'once'},'approve once '+p.id);
    const b2=$('button','Approve for hours:');b2.onclick=()=>act({act:'approve',request:p.id,choice:'hours',hours:parseInt(h.value,10)},'approve '+h.value+' h '+p.id);
    const b3=$('button','Approve until revoked');b3.onclick=()=>act({act:'approve',request:p.id,choice:'forever'},'approve until revoked '+p.id);
    const b4=$('button','Deny');b4.onclick=()=>act({act:'deny',request:p.id},'deny '+p.id);
    c.append(b1,b2,h,b3,b4);P.append(c)}
  for(const r of s.program_requests){const c=$('div',undefined,'card');
    c.append($('div',(r.kind==='program'?'Program request ':'Bind request ')+r.id+', asked '+when(r.first)));
    for(const l of r.what)c.append($('div',l,'k'));
    if(r.reason)c.append($('div','The agent says: '+r.reason,'agent'));
    const a=$('button','Approve');a.onclick=()=>act({act:'request_approve',request:r.id},'approve '+r.kind+' request '+r.id);
    const d=$('button','Deny');d.onclick=()=>act({act:'request_deny',request:r.id},'deny '+r.kind+' request '+r.id);
    c.append(a,d);P.append(c)}
  if(s.program_requests.length&&P.firstChild&&P.firstChild.tagName==='P')P.firstChild.remove();
  const R=document.getElementById('programs');R.replaceChildren();
  if(!s.programs.length)R.append($('p','No programs yet: every consumer still uses the shared jarvis token.'));
  for(const p of s.programs){const c=$('div',undefined,'card');
    c.append($('div','Program '+p.name+' ('+p.status+'), token file '+p.token_file));
    for(const l of p.what)c.append($('div',l,'k'));
    const x=$('button',p.status==='active'?'Suspend':'Resume');x.onclick=()=>act({act:p.status==='active'?'program_suspend':'program_resume',name:p.name},(p.status==='active'?'suspend ':'resume ')+p.name);
    const y=$('button','Remove (its token stops working)');y.onclick=()=>act({act:'program_remove',name:p.name},'remove the program '+p.name);
    c.append(x,y);R.append(c)}
  if(!s.grants.length)G.append($('p','No grants.'));
  for(const g of s.grants){const c=$('div',undefined,'card');
    c.append($('div','Grant '+g.id+' ('+g.state+'): '+g.client+' may '+g.action+' on '+g.service));facts(c,g.facts);
    c.append($('div',g.duration+', ends '+when(g.ends)+', calls '+g.calls+', approved by passkey '+g.approved_by,'k'));
    if(g.state==='active'){const b=$('button','Revoke');b.onclick=()=>act({act:'revoke',grant:g.id},'revoke '+g.id);c.append(b)}
    G.append(c)}
  for(const k of s.passkeys){const d=$('div',k.name+' ('+k.alg+', '+k.id+') ','k');
    if(s.passkeys.length>1){const b=$('button','Remove this passkey');b.onclick=()=>act({act:'remove_passkey',passkey:k.id},'remove passkey '+k.name+' (sign with ANOTHER passkey)');d.append(b)}
    K.append(d)}
  const add=$('button','Add a passkey');add.onclick=()=>act({act:'add_passkey'},'add a passkey');K.append(add);
  const O=document.getElementById('owned'),o=s.owned;O.replaceChildren();
  if(!s.passkeys.length)O.append($('p','No passkey is enrolled, so nothing can be kept or shown here yet. Until then, as root on the Pi, in your own terminal: sudo /opt/keeper/bin/age -d -i /var/lib/keeper/keeper.key /var/lib/keeper/owned/FILE.age (FILE is listed under each entry).','agent'));
  if(o){for(const r of o.requests){const c=$('div',undefined,'card');
      c.append($('div','Show request '+r.id+' for '+r.name+', asked '+r.count+' time(s), last '+when(r.last)));
      if(r.reason)c.append($('div','The agent says: '+r.reason,'agent'));
      c.append($('div','Show draws the value on this page only, for you. The agent learns only "shown" or "refused".','k'));
      const b1=$('button','Show');b1.onclick=()=>act({act:'reveal',name:r.name,request:r.id},'show '+r.name);
      const b2=$('button','Refuse');b2.onclick=()=>act({act:'reveal_refuse',request:r.id},'refuse '+r.id);c.append(b1,b2);O.append(c)}
    if(!o.entries.length)O.append($('p','Nothing kept yet.'));
    for(const e of o.entries){const c=$('div',undefined,'card');c.append($('div',e.name+(e.note?': '+e.note:'')));
      c.append($('div','File '+e.file+', '+(e.source==='door'?'kept here':'imported by root')+'. '+(e.shown_today?'Shown today: '+e.shown_today+' time(s), last '+when(e.last_shown)+'.':'Not shown today.'),'k'));
      const b=$('button','Show ('+o.seconds+' s)');b.onclick=()=>act({act:'reveal',name:e.name},'show '+e.name);c.append(b);O.append(c)}}}
async function enrol(){
  const t=new URLSearchParams(location.hash.slice(1)).get('t');
  document.getElementById('main').hidden=true;document.getElementById('enrol').hidden=false;
  document.getElementById('go').onclick=async()=>{
    try{const o=await post('/api/enrol/options',{token:t});
      const c=await navigator.credentials.create({publicKey:{challenge:unb(o.challenge),rp:o.rp,user:{id:unb(o.user.id),name:o.user.name,displayName:o.user.displayName},
        pubKeyCredParams:o.alg.map(a=>({type:'public-key',alg:a})),timeout:o.timeout,attestation:'none',
        authenticatorSelection:{userVerification:'required',residentKey:'preferred'},excludeCredentials:o.exclude.map(id=>({type:'public-key',id:unb(id)}))}});
      const out=await post('/api/enrol/finish',{token:t,name:document.getElementById('name').value,credential:{id:b64u(c.rawId),clientDataJSON:b64u(c.response.clientDataJSON),attestationObject:b64u(c.response.attestationObject)}});
      msg('Passkey added ('+out.alg+'). You can close this page.');history.replaceState(null,'','/')
    }catch(e){msg('Not added: '+e.message)}}}
if(location.pathname==='/enrol')enrol();else{document.getElementById('enrol').hidden=true;document.getElementById('reveal').hidden=true;
  document.getElementById('keep').onclick=keep;load()}
"""


def door_page():
    import base64 as _b
    sh = "'sha256-%s'" % _b.b64encode(hashlib.sha256(SCRIPT.encode()).digest()).decode()
    st = "'sha256-%s'" % _b.b64encode(hashlib.sha256(STYLE.encode()).digest()).decode()
    csp = ("default-src 'none'; script-src %s; style-src %s; connect-src 'self'; img-src 'none'; base-uri 'none'; "
           "form-action 'none'; frame-ancestors 'none'" % (sh, st))
    html = ("<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
            "<title>Secret Keeper Door</title><style>%s</style></head><body>"
            "<h1>Secret Keeper: the Door</h1><div class=k>This page belongs to the keeper, not to Jarvis. Every change needs your passkey.</div>"
            "<div><a href='/registry'>Registry of secrets</a> (opens with your password)</div>"
            "<div id=msg class=msg></div>"
            "<div id=reveal></div>"
            "<div id=main><div id=watch></div><h2>Waiting for you</h2><div id=pending></div><h2>Grants</h2><div id=grants></div><h2>Programs</h2><div id=programs></div><h2>Passkeys</h2><div id=keys></div>"
            "<h2>Kept for you</h2><div class=k>Values you keep for yourself. Only you see one, here, after your passkey; the agent can ask, never read.</div><div id=owned></div>"
            "<div class=card><div>Keep a new value (typed here, never in a chat)</div><input id=kname placeholder=name> <input id=knote placeholder='note (optional)'> "
            "<input id=kvalue type=password autocomplete=off placeholder=value> <button id=keep>Keep (passkey)</button></div></div>"
            "<div id=enrol><h2>Add a passkey</h2><p>Name it (for example: phone, YubiKey).</p><input id=name value=phone> "
            "<button id=go>Create passkey</button></div>"
            "<script>%s</script></body></html>") % (STYLE, SCRIPT)
    return {"html": html.encode(), "csp": csp}


def main(argv=None):
    ap = argparse.ArgumentParser(description="The Door: start an enrolment (prints a one-time address, 10 minutes).")
    ap.add_argument("cmd", choices=["enrol-start"])
    ap.add_argument("--config", default="/etc/keeper/keeperd.json")
    a = ap.parse_args(argv)
    import keeperd
    cfg = keeperd.load_config(a.config)

    class K:  # the Door's storage needs the vault's save and ledger only
        pass
    k = K()
    k.cfg = cfg
    k.vault = keeperd.Vault(cfg)
    d = Door(k)
    token = d.enrol_token(time.time(), "root")
    print("Open this on the phone within 10 minutes (one use): %s/enrol#t=%s" % (d.origin, token))
    return 0


if __name__ == "__main__":
    sys.exit(main())
