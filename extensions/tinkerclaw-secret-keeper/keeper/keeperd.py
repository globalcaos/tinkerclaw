#!/usr/bin/env python3
"""The keeper daemon, v1 (plan 4.2, 4.3, 4.5, 4.9): Jarvis USES a key without HAVING it. Python stdlib + the `age` binary.

FOR: holding the vault (one age file per secret), taking over adoptions from the scrubber and the ingest filter
     (`confirm`), binding a secret to a service (`attach`, rule 5 of plan 4.3), and the `http` verb: a proxy on
     127.0.0.1 that places the key in the one header the catalogue names, for the hosts, methods and paths the
     catalogue allows, and streams the answer back. There is no `reveal`: no call returns a value.
DERIVED: 2026-11-28, turn 07. Interim placement (master decision Q1 = C): system user `keeper` on the Jarvis Pi itself.
     HONEST LIMIT: root on this Pi (and so any member of the docker group) can read the vault and this process. This
     design stops a data thief who copies files and a hijacked non-root Jarvis; it does not stop root. Moving the
     keeper to its own machine later changes the socket/proxy ADDRESS in the clients and nothing else.
CHANGE: paths and ports come from the config file (default /etc/keeper/keeperd.json, root-owned); the catalogue
     (/etc/keeper/catalogue.json, root-owned) is read, never written, by this process. The code runs from a root-owned
     copy (/opt/keeper), so the user it serves cannot change it.

RPC (unix socket, one JSON line in, one JSON line out; the caller's uid must be in `allowed_uids`, SO_PEERCRED):
  {"op":"status"}                                   -> counts, bound service names, catalogue service names
  {"op":"owned_list"}                               -> the owned part of status (names, shown_today); uid 0 may call it
                                                       too (keeper-owned.py list), though not status
  {"op":"confirm","handle":H,"ciphertext":B64,"meta":{...}}  -> the spool file opens with the keeper key; it becomes
                                                       vault/<H>.age (keeper-owned) and an index entry without value
  {"op":"attach","handle":H,"service":S}            -> bind H to S if S is Tier A and the value passes S's D2 rule
  {"op":"scrubber_heartbeat",...} / {"op":"scrubber_ack"}  -> the keeper's watch on the scrubber (keeper/heartbeat.py,
                                                       turn 11); ack from root or the keeper user only
Proxy: http://127.0.0.1:<port>/<service>/<path>[?query]  header X-Keeper-Client: <client token>
       A service with "inject": "form" (2026-11-29, Amazon's token exchange) gets the key as ONE field of an
       application/x-www-form-urlencoded body instead of a header: the client sends the other fields, each named in
       the service's `form` list (and, where the list pins them, with one of its values); the keeper adds the key
       field (form_inject below). The client can never name the key field itself.
       http://127.0.0.1:<port>/healthz  -> 200, empty, no token and no ledger line (turn 10)
       /whoami with the token -> the program (or legacy client) it belongs to and its service names (turn 16)
       the same proxy on the unix socket proxy_socket: the caller's uid, unit, comm and command-line hash go into the
       ledger, and a program may be held to it (turn 16, keeper/programs.py)
Turn 16 RPC: {"op":"request_program","name":N,"services":{S:{"routes":[...],"daily_max":n}},"reason":R}  (the agent asks)
             {"op":"program_admin","do":"list|add|set|remove|suspend|resume|approve|deny|bind|requests",...}  uid 0 only
"""
import argparse
import base64
import hashlib
import hmac
import http.client
import http.server
import json
import os
import re
import socket
import socketserver
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
HANDLE_RE = re.compile(r"^[a-z2-7]{8}$")
SERVICE_RE = re.compile(r"^[a-z][a-z0-9-]{0,40}$")
HEADER_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")  # an HTTP header token; Manus uses API_KEY
HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
       "host", "content-length", "x-keeper-client"}
BAD_PATH = re.compile(r"(\.\.|//|%2e|%2f|%5c|%3a|#|\\|[\x00-\x1f\x7f])", re.I)  # %3a, # since turn 12
# turn 12: routes (method + pattern pairs) and query allow-lists. `*:verb` is a pattern segment that matches `name:verb`.
VERB_SEG = re.compile(r"^\*:([A-Za-z][A-Za-z0-9]{0,63})$")
QNAME_SHOWN = re.compile(r"^[A-Za-z0-9_.\-\[\]]{1,64}$")
FORM_NAME = re.compile(r"^[A-Za-z0-9_.\-]{1,64}$")  # a form field name the catalogue may list (2026-11-29)
FORM_MAX_BYTES = 16384  # what the client sends to a form service; Amazon's exchange is about 150 bytes
ROUTE_METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"}
# turn 10: a probe path may lie outside the proxy's paths (root writes it, the keeper sends it itself), never on these
CREDENTIAL_PATH = re.compile(r"(?i)(^|/)(keys|api_keys|api-keys|api-tokens|admin_api_keys|client_secrets|tokens|credentials|secrets|service_accounts)(/|$)")
DEFAULTS = {
    "state_dir": "/var/lib/keeper", "key": "/var/lib/keeper/keeper.key", "recipients": "/etc/keeper/recipients.txt",
    "socket": "/run/keeper/keeper.sock", "socket_group": "keeper-clients", "proxy_host": "127.0.0.1", "proxy_port": 18921,
    # turn 10: each uid in allowed_uids also gets a POSIX ACL entry on both sockets (keeper/sockacl.py), so a process
    # that started before the keeper-clients group existed connects without a new login. "" = the group alone.
    "setfacl_bin": "/usr/bin/setfacl",
    "catalogue": "/etc/keeper/catalogue.json", "client_tokens": "/etc/keeper/client-tokens", "allowed_uids": [1000],
    "age_bin": "/opt/keeper/bin/age", "rules": "/opt/keeper/rules/detectors.json", "cafile": None, "key_cache_seconds": 300,
    "upstream_timeout": 300,
    # turn 09: service names and probe status codes, world-readable, so a client without the keeper-clients group
    # (switch-consumer.py, the plumber) can see which keys are dead. No value, no handle.
    "liveness_file": "/run/keeper/liveness.json",
    # turn 09: request bodies stream through in blocks (an audio upload is never held whole); above this, 413
    "max_body_mb": 512,
    # turn 09: the ssh verb (keeper/ssh_agent.py). Off until the master turns it on after importing a key.
    "ssh_enabled": False, "ssh_socket": "/run/keeper/ssh-agent.sock", "ssh_internal_dir": "/run/keeper/ssh-internal",
    "ssh_known_hosts": "/var/lib/keeper/ssh/known_hosts", "ssh_agent_bin": "/usr/bin/ssh-agent",
    "ssh_add_bin": "/usr/bin/ssh-add",
    # turn 10: the Door (keeper/door.py), Tier B grants approved with a passkey. Off until the master enrols a passkey.
    "door_enabled": False, "door_host": "127.0.0.1", "door_port": 18922, "door_rp_id": "jarvis.example.ts.net",
    "door_origin": "https://jarvis.example.ts.net:8447", "door_pending_cap": 20,
    "door_ssh_once_seconds": 600,
    # turn 16: programs (keeper/programs.py). Token files land here (owner keeper, 0400 + a read ACL for the program's
    # uid); the installer makes the folder 0711 keeper. proxy_socket: the proxy on a unix socket, where the keeper sees
    # the caller's uid and pid (SO_PEERCRED). bind_uids: who may bind a vault value to a service straight from the
    # socket; anyone else's attach becomes a request at the Door.
    # None = beside the defaults: <socket folder>/proxy.sock and <parent of state_dir>/keeper-programs (live:
    # /run/keeper/proxy.sock and /var/lib/keeper-programs; "" switches the unix proxy off).
    "program_token_dir": None, "proxy_socket": None, "bind_uids": [0],
    # turn 14: the socket probe sends real requests; at most one per this many seconds
    "probe_min_seconds": 600,
    # turn 25: the secret registry at the Door. The socket of the root password helper (install/keeper-pwcheck.py) and
    # how long one correct password keeps the page open.
    "registry_pwcheck_socket": "/run/keeper-pwcheck.sock", "registry_session_seconds": 300,
    # turn 19 (replaces turn 15's call cap, which stopped redaction for 6 h on 2026-11-29): bytes of NEW vault entries per
    # uid per UTC day. An "already" answer is free. Why bytes and no call cap: the agent's uid owns the spool on the same
    # disk and can fill that directly, so the cap's only job is to bound how fast the vault itself can grow. One entry is
    # an age file of under 1 KB; 64 MB is more than 60,000 new entries a day (the whole old backlog was 15,287).
    "vault_new_mb_per_day": 64,
}
# turn 19: keys whose default is None take any of these types; every other key must have its default's type
NONE_TYPES = {"cafile": (str,), "program_token_dir": (str,), "proxy_socket": (str,), "socket_group": (str,)}


class LimitedBody:
    """The request body as a file for http.client: at most `n` bytes from the client socket, read block by block, so
    an upload passes through without being held in memory (turn 09)."""

    def __init__(self, f, n):
        self.f, self.left = f, n

    def read(self, size=-1):
        if self.left <= 0:
            return b""
        size = self.left if size is None or size < 0 or size > self.left else size
        data = self.f.read(size)
        self.left = 0 if not data else self.left - len(data)
        return data


def key_forms(k):
    """Turn 15: every form of the key a vendor could echo, built once from the key's bytes, so no per-vendor list is
    needed: the key itself, URL-encoded (upper and lower hex digits), hex (both cases), and base64 in the standard and
    the URL-safe alphabets. Base64 depends on where the key sits in the encoded data (3 alignments), so for each
    alignment only the characters that depend on the key's bytes alone are kept: that core is found with padding or
    without it, alone or inside a larger encoded blob; at most one character at each end stays visible (< 6 bits)."""
    forms = {k, k.hex().encode(), k.hex().upper().encode()}
    q = urllib.parse.quote(k, safe="").encode()
    forms |= {q, re.sub(rb"%[0-9A-F]{2}", lambda m: m.group(0).lower(), q)}
    for o in range(3):
        enc = base64.b64encode(b"\0" * o + k)
        total = 8 * (o + len(k))
        core = bytes(c for i, c in enumerate(enc) if 6 * i >= 8 * o and 6 * i + 6 <= total)
        forms |= {core, core.translate(bytes.maketrans(b"+/", b"-_"))}
    return sorted((f for f in forms if f), key=len, reverse=True)


class KeyMask:
    """Turn 14 (attack review): a vendor can echo the key back (an error body that quotes it, an echo endpoint). The
    keeper masks the key's bytes in the response with stars of the same length (a Content-Length stays right); since
    turn 15 also its encoded forms (key_forms). Between reads it holds back only a tail that could be the start of a
    form, so a key split across two reads is still found and an SSE event is not delayed."""

    def __init__(self, secret):
        self.k = secret.encode()
        self.forms = key_forms(self.k)
        self.hold = b""
        self.hits = 0

    def found_in(self, text):
        """True when a header value carries the key in any form."""
        b = text.encode("utf-8", "replace")
        return any(f in b for f in self.forms)

    def feed(self, chunk):
        buf = self.hold + chunk
        for f in self.forms:  # longest first: a shorter form never matches inside stars
            n = buf.count(f)
            if n:
                self.hits += n
                buf = buf.replace(f, b"*" * len(f))
        keep = 0
        for f in self.forms:  # the longest tail that is the start of a form; only where its first byte occurs
            i = buf.find(f[:1], max(0, len(buf) - len(f) + 1))
            while i != -1 and len(buf) - i > keep:
                if f.startswith(buf[i:]):
                    keep = len(buf) - i
                    break
                i = buf.find(f[:1], i + 1)
        self.hold = buf[len(buf) - keep:] if keep else b""
        return buf[:len(buf) - keep] if keep else buf

    def flush(self):
        out, self.hold = self.hold, b""
        return out


class Refused(Exception):
    """A request the rules do not allow. The message is fixed text, never content."""

    def __init__(self, status, reason, extra=None):
        super().__init__(reason)
        self.status = status
        self.reason = reason
        self.extra = extra or {}  # turn 10: ids the caller needs (a Door request id and address), never content


def clean_text(text):
    """The agent's free text for the Door page, cleaned as the Door cleans a grant reason (turn 14)."""
    if not text:
        return None
    import door  # beside this file
    return door.clean_reason(text)


def utc_now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class ConfigError(Exception):
    pass


def check_config_values(user):
    """Turn 19: every key known, every value of its default's type (an int where a float is allowed). Raises
    ConfigError with the reason. The 2026-11-29 outage: two keys the code read with cfg.get were refused here."""
    if not isinstance(user, dict):
        raise ConfigError("the config is not a JSON object")
    unknown = set(user) - set(DEFAULTS) - {"_note"}
    if unknown:
        raise ConfigError("unknown config keys: %s" % ", ".join(sorted(unknown)))
    for k, v in user.items():
        if k == "_note" or v is None:
            continue
        d = DEFAULTS[k]
        want = NONE_TYPES.get(k, (str,)) if d is None else ((int, float) if isinstance(d, float) else (type(d),))
        if isinstance(v, bool) and bool not in want:
            raise ConfigError("%s must be %s, not a boolean" % (k, want[0].__name__))
        if not isinstance(v, want):
            raise ConfigError("%s must be %s, not %s" % (k, want[0].__name__, type(v).__name__))
        if isinstance(d, (int, float)) and not isinstance(d, bool) and v < 0:
            raise ConfigError("%s must not be negative" % k)


def load_config(path):
    cfg = dict(DEFAULTS)
    try:
        with open(path, encoding="utf-8") as f:
            user = json.load(f)
        check_config_values(user)
    except (OSError, ValueError, ConfigError) as e:
        raise SystemExit("keeperd: %s" % e)
    cfg.update({k: v for k, v in user.items() if k != "_note"})
    return cfg


def load_detectors(rules):
    sys.path.insert(0, os.path.join(HERE, "..", "scrubber"))  # source tree; /opt/keeper ships detect.py beside this file
    sys.path.insert(0, HERE)
    import detect  # noqa: E402
    return detect, detect.load_detectors(rules)


def probe_verdict(p, keyed, kbody, control, cbody):
    """alive / dead / unknown from a keyed GET and the same GET with no key (turn 08; vendor refusals turn 10).
    A refusal of the key: 401 or 403, unless the body holds the probe's `wrong_scope_body` (DeepInfra answers 403
    naming a scope the key lacks: that says nothing about inference); or a status in the probe's `dead_statuses` whose
    body holds `dead_body` when one is set (Brave answers 422 SUBSCRIPTION_TOKEN_INVALID for a dead key, and 422 for a
    request it cannot validate with a good key). dead = the keyed GET is refused. alive = the keyed GET is 2xx and the
    keyless one answered 401, 403 or a dead status (a missing key may be reported apart from a wrong one). unknown =
    anything else, including an endpoint that answers without a key (it proves nothing). Bodies: searched, not kept."""
    extra = set(p.get("dead_statuses") or [])
    marker = (p.get("dead_body") or "").encode()
    scope = (p.get("wrong_scope_body") or "").encode()
    if keyed in (401, 403):
        dead = not (scope and scope in kbody)
    else:
        dead = keyed in extra and (not marker or marker in kbody)
    if dead:
        return "dead"
    if keyed is not None and 200 <= keyed < 300 and (control in (401, 403) or control in extra):
        return "alive"
    return "unknown"


def daily_max(s):
    """A service's calls-per-UTC-day ceiling (turn 10): catalogue `daily_max` as {"calls": N, "_why": "..."} or a bare N.
    -> N, or None when the service has none (counted, not capped)."""
    d = s.get("daily_max")
    if isinstance(d, dict):
        d = d.get("calls")
    return d if isinstance(d, int) and not isinstance(d, bool) and d >= 0 else None


class DailyCount:
    """Calls per service per UTC day (turn 10): rate_per_min alone lets a hijacker inside the catalogue spend all day.
    Kept in state_dir/daily.json (service names and counts, no value) so a restart does not reset it. One ledger line
    at 80 % of a ceiling and one at the first call it refuses, each once per service per day."""

    def __init__(self, path, ledger):
        self.path, self.ledger = path, ledger
        self.lock = threading.Lock()
        self.day, self.counts, self.noted = self.today(), {}, set()
        try:
            with open(path, encoding="utf-8") as f:
                saved = json.load(f)
            if saved.get("day") == self.day:
                self.counts = {str(k): int(v) for k, v in (saved.get("counts") or {}).items()}
                self.noted = set(saved.get("noted") or [])
        except (OSError, ValueError, TypeError, AttributeError):
            pass

    @staticmethod
    def today():
        return time.strftime("%Y-%m-%d", time.gmtime())

    def _roll(self):
        day = self.today()
        if day != self.day:
            self.day, self.counts, self.noted = day, {}, set()

    def count(self, service):
        with self.lock:
            self._roll()
            return self.counts.get(service, 0)

    def take(self, service, ceiling):
        """Count one call, or raise Refused(429) once the day's count has reached the ceiling."""
        with self.lock:
            self._roll()
            n = self.counts.get(service, 0)
            if ceiling is not None and n >= ceiling:
                if "reached:" + service not in self.noted:
                    self.noted.add("reached:" + service)
                    self._save()
                    self.ledger("ceiling", "reached", service, n, ceiling)
                raise Refused(429, "daily ceiling")
            self.counts[service] = n = n + 1
            if ceiling and n * 5 >= ceiling * 4 and "warning:" + service not in self.noted:
                self.noted.add("warning:" + service)
                self.ledger("ceiling", "warning", service, n, ceiling)
            self._save()

    def _save(self):
        try:
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(self.path), prefix=".daily-")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"day": self.day, "counts": self.counts, "noted": sorted(self.noted)}, f, sort_keys=True)
            os.replace(tmp, self.path)
        except OSError as e:
            sys.stderr.write("keeperd: could not save the daily counts (%s)\n" % e.strerror)


def _seg_ok(pat, seg):
    """`*`: one non-empty segment WITHOUT a colon. `*:verb`: `name:verb` with a non-empty name and exactly that verb.
    Anything else: the literal segment."""
    if pat == "*":
        return bool(seg) and ":" not in seg
    m = VERB_SEG.match(pat)
    if m:
        name, sep, verb = seg.partition(":")
        return bool(name) and sep == ":" and verb == m.group(1)
    return pat == seg


def path_allowed(path, patterns):
    """-> the matching pattern or None. `*` is one non-empty segment (no colon), `*:verb` is `name:verb`, a final `**`
    is any rest (even empty)."""
    if BAD_PATH.search(path) or not path.startswith("/"):
        return None
    segs = path.split("/")[1:]
    for pat in patterns:
        ps = pat.split("/")[1:]
        ok = True
        for i, p in enumerate(ps):
            if p == "**" and i == len(ps) - 1:
                break
            if i >= len(segs) or not _seg_ok(p, segs[i]):
                ok = False
                break
        else:
            ok = ok and len(segs) == len(ps)
        if ok:
            return pat
    return None


def route_match(method, path, s):
    """-> (pattern, the route's own query list or None). With `routes` (turn 12) only those method + pattern pairs
    pass; without them, any of `methods` on any of `paths` (v1). Raises Refused 405 or 403."""
    routes = s.get("routes")
    if routes is None:
        if method not in s["methods"]:
            raise Refused(405, "method not allowed for this service")
        pat = path_allowed(path, s["paths"])
        if pat is None:
            raise Refused(403, "path not allowed for this service")
        return pat, None
    path_hit = False
    for r in routes:
        pat = path_allowed(path, [r[1]])
        if pat is None:
            continue
        path_hit = True
        if r[0] == method:
            return pat, (r[2] if len(r) > 2 else None)
    if path_hit:
        raise Refused(405, "method not allowed for this path")
    raise Refused(403, "path not allowed for this service")


def query_check(raw_query, allowed):
    """allowed = a list of parameter names, or None (not checked). Each name is compared after ONE decode (the vendor
    decodes too); a name still holding % after that, a repeated name and an empty name are refused. The refusal names
    the parameter when its characters are plain, never its value."""
    if allowed is None or raw_query is None:
        return
    if ";" in raw_query:  # turn 14: some servers split on ';' too: `limit=1;forcePermissionLevel=…` hid a parameter
        raise Refused(403, "query separator ; not allowed")
    seen = set()
    for part in raw_query.split("&"):
        if part == "":
            continue
        name = urllib.parse.unquote_plus(part.split("=", 1)[0])
        shown = name if QNAME_SHOWN.match(name) else "(a name with other characters)"
        if not name or "%" in name or name not in allowed:
            raise Refused(403, "query parameter %s not allowed" % shown)
        if name in seen:
            raise Refused(403, "query parameter %s repeated" % shown)
        seen.add(name)


def catalogue_problem(s):
    """-> None, or what is malformed in one service's routes, patterns or query lists (checked at load)."""
    routes = s.get("routes")
    if routes is not None:
        if not isinstance(routes, list):
            return "routes"
        for r in routes:
            if not (isinstance(r, list) and len(r) in (2, 3) and r[0] in ROUTE_METHODS and isinstance(r[1], str)):
                return "route"
            if len(r) == 3 and not (isinstance(r[2], list) and all(isinstance(x, str) for x in r[2])):
                return "route query"
    pats = list(s.get("paths", [])) + [r[1] for r in (routes or [])]
    for pat in pats:
        if not pat.startswith("/") or any(c in pat for c in "?#%"):
            return "pattern"  # a query is never part of a pattern: the `query` field owns it
        if any(":" in seg and not VERB_SEG.match(seg) for seg in pat.split("/")[1:]):
            return "pattern"
    q = s.get("query")
    if q is not None and not (isinstance(q, list) and all(isinstance(x, str) for x in q)):
        return "query"
    inject = s.get("inject", "header")  # the header and its template are checked at load (Keeper.__init__)
    if inject == "form":
        f, field = s.get("form"), s.get("form_field")
        if "header" in s or "template" in s or not isinstance(field, str) or not FORM_NAME.match(field):
            return "form_field"  # one place for the key: a form service has no header
        if not isinstance(f, dict) or field in f:
            return "form"  # the key field is the keeper's, never on the client's list
        for name, pin in f.items():
            if not FORM_NAME.match(name) or not (pin is None or (isinstance(pin, list) and pin and all(isinstance(x, str) for x in pin))):
                return "form"
    elif inject != "header":
        return "inject"
    return None


def form_fields(raw, content_type, s):
    """2026-11-29. For a service with "inject": "form": the client's fields, checked BEFORE the vault value is opened.
    raw = the client's body (bytes). Every name is compared after one decode, as the vendor decodes; a name outside
    `form`, a repeated name, a pinned field with another value, the key field itself (it is never on the list), `;` (some
    servers split on it too), a body that is not plain ASCII and a content type that is not a form are refused. A
    refusal names the field when its characters are plain, never a value. -> [(name, value)] in the client's order."""
    if (content_type or "").split(";", 1)[0].strip().lower() != "application/x-www-form-urlencoded":
        raise Refused(415, "send an application/x-www-form-urlencoded body")
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError:
        raise Refused(400, "the form body is not ASCII")
    if ";" in text:
        raise Refused(403, "form separator ; not allowed")
    allowed, seen, pairs = s["form"], set(), []
    for part in text.split("&") if text else []:
        if part == "" or "=" not in part:
            raise Refused(400, "a form field without =")
        k, v = part.split("=", 1)
        name, val = urllib.parse.unquote_plus(k), urllib.parse.unquote_plus(v)
        shown = name if QNAME_SHOWN.match(name) else "(a name with other characters)"
        if name not in allowed:
            raise Refused(403, "form field %s not allowed" % shown)
        if name in seen:
            raise Refused(403, "form field %s repeated" % shown)
        if allowed[name] is not None and val not in allowed[name]:
            raise Refused(403, "form field %s: value not allowed" % shown)
        seen.add(name)
        pairs.append((name, val))
    return pairs


def form_body(pairs, s, value):
    """The body sent upstream: the checked fields, then the key field the catalogue names (URL-encoded)."""
    return urllib.parse.urlencode(pairs + [(s["form_field"], value)]).encode("ascii")


class Vault:
    """vault/<id>.age (encrypted to the recipients), index.json and bindings.json (no values), ledger.tsv."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.dir = os.path.join(cfg["state_dir"], "vault")
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        self.index_path = os.path.join(cfg["state_dir"], "index.json")
        self.bind_path = os.path.join(cfg["state_dir"], "bindings.json")
        self.ledger_path = os.path.join(cfg["state_dir"], "ledger.tsv")
        self.lock = threading.Lock()
        self.cache = {}

    def _load(self, p):
        if not os.path.exists(p):
            return {}
        with open(p, encoding="utf-8") as f:
            return json.load(f)

    def _save(self, p, obj):
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p), prefix=".tmp-")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, indent=1, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, p)

    def index(self):
        return self._load(self.index_path)

    def bindings(self):
        return self._load(self.bind_path)

    def decrypt(self, vid):
        """The value, in memory only. Cached for key_cache_seconds so a busy proxy does not run age per request."""
        hit = self.cache.get(vid)
        if hit and hit[1] > time.monotonic():
            return hit[0]
        p = os.path.join(self.dir, vid + ".age")
        r = subprocess.run([self.cfg["age_bin"], "-d", "-i", self.cfg["key"], p], capture_output=True)
        if r.returncode != 0:
            raise Refused(500, "vault entry does not open")
        value = r.stdout.decode("utf-8").strip("\n")
        self.cache[vid] = (value, time.monotonic() + self.cfg["key_cache_seconds"])
        return value

    def ledger(self, *fields):
        line = "\t".join([utc_now()] + [str(f).replace("\t", " ").replace("\n", " ") for f in fields]) + "\n"
        with self.lock:
            fd = os.open(self.ledger_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            try:
                os.write(fd, line.encode("utf-8"))
            finally:
                os.close(fd)


class Keeper:
    Refused = Refused  # for keeper/door.py
    path_allowed = staticmethod(path_allowed)
    route_match = staticmethod(route_match)

    def __init__(self, cfg):
        self.cfg = cfg
        if cfg.get("proxy_socket") is None:  # turn 16: beside the rpc socket
            cfg["proxy_socket"] = os.path.join(os.path.dirname(cfg["socket"]), "proxy.sock")
        if cfg.get("program_token_dir") is None:  # turn 16: beside state_dir, which is 0700 and closed to programs
            cfg["program_token_dir"] = os.path.join(os.path.dirname(os.path.abspath(cfg["state_dir"])), "keeper-programs")
        self.vault = Vault(cfg)
        self.detect, self.det = load_detectors(cfg["rules"])
        with open(cfg["catalogue"], encoding="utf-8") as f:
            cat = json.load(f)
        self.catalogue = cat["services"]
        self.ssh_keys = {k: v for k, v in cat.get("ssh_keys", {}).items() if not k.startswith("_")}
        self.ssh = None
        self.door = None
        self.monotonic = time.monotonic  # the rate window's clock; tests replace it (turn 13)
        self.last_probe = -1e9
        self.rate_lock = threading.Lock()  # turn 14: parallel requests could all read the same window and all pass
        for name, s in self.catalogue.items():
            header_bad = s.get("inject", "header") == "header" and (  # a form service has none (2026-11-29)
                not HEADER_RE.match(str(s.get("header", ""))) or "{key}" not in str(s.get("template", "")))
            if not SERVICE_RE.match(name) or header_bad or ("daily_max" in s and daily_max(s) is None) or catalogue_problem(s):
                raise SystemExit("keeperd: catalogue entry %s is malformed" % name)
        self.tokens = {}
        with open(cfg["client_tokens"], encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) == 2 and not line.startswith("#"):
                    self.tokens[parts[1]] = parts[0]
        self.rate = {}
        self.confirm_use = {}  # turn 15: (UTC day, uid) -> [new entries, bytes] (turn 19: bytes are the quota)
        self.refusals = {}  # turn 19: refusal lines per minute
        self.daily = DailyCount(os.path.join(cfg["state_dir"], "daily.json"), self.vault.ledger)  # turn 10
        self.publish_lock = threading.Lock()
        self.servers = []
        self.heartbeat = None  # turn 11: keeper/heartbeat.py, started with the server
        import programs  # beside this file in /opt/keeper and in the source tree (turn 16)
        self.programs = programs.Programs(self)
        import owned  # turn 24: values the owner keeps for himself; its own store, shown at the Door only
        self.owned = owned.Owned(self)
        import registry  # turn 25: one card per secret, no value; read and changed at the Door
        self.registry = registry.Registry(cfg["state_dir"], self.vault._load, self.vault._save, self.vault.ledger,
                                          detect=lambda text: self.detect.detect(text, self.det))

    # ------------------------------------------------------------------ rpc
    def rpc(self, req, uid, pid=None):
        if req.get("op") in ("scrubber_heartbeat", "scrubber_ack", "plumber_heartbeat") and self.heartbeat:
            return self.heartbeat.rpc(req, uid, pid)  # its own uid rules: the ack is root's or the keeper's only
        if req.get("op") == "program_admin":
            if uid != 0:
                raise Refused(403, "program changes are root's or the Door's")
            return self.program_admin(req)
        if req.get("op") == "owned_import":
            # turn 24: a sealed file root already holds becomes an owned entry. Root only, like program_admin: zone J
            # adds an owned entry only by asking the owner to type it at the Door.
            if uid != 0:
                raise Refused(403, "an owned entry is imported by root, or added at the Door")
            return self.owned_import(req)
        if req.get("op") == "registry_import":
            if uid != 0:  # turn 25: cards go in by root's file, or by the owner at the Door
                raise Refused(403, "cards are imported by root, or edited at the Door")
            return self.registry_import(req)
        if req.get("op") == "owned_list" and (uid == 0 or uid in self.cfg["allowed_uids"]):
            return {"ok": True, "owned": self.owned_names()}  # `keeper-owned.py list`: root gets this, not status
        if uid not in self.cfg["allowed_uids"]:
            raise Refused(403, "caller uid not allowed")
        op = req.get("op")
        if op == "status":
            idx = self.vault.index()
            return {"ok": True, "vault_entries": len(idx), "bound": sorted(self.vault.bindings()), "services": sorted(self.catalogue),
                    "scrubber": self.heartbeat.status() if self.heartbeat else None,
                    "liveness": self.liveness(),
                    "ssh": {"loaded": self.ssh.loaded, "skipped": self.ssh.skipped} if self.ssh else None,
                    "door": self.door.summary() if self.door else None,
                    "programs": [{"name": p["name"], "status": p["status"], "services": sorted(p["services"])} for p in self.programs.public()],
                    "owned": self.owned_names()}
        if op == "confirm":
            return self.confirm(req, uid)
        if op == "attach":
            return self.attach(req, uid)
        if op == "request_program":
            return self.request_program(req)
        if op == "probe":
            # turn 14: a probe sends real requests (Brave bills each search): at most one per probe_min_seconds
            now = self.monotonic()
            if now - self.last_probe < self.cfg["probe_min_seconds"]:
                raise Refused(429, "a probe ran less than %ds ago" % self.cfg["probe_min_seconds"])
            self.last_probe = now
            only = req.get("services")
            return {"ok": True, "results": self.probe(only if isinstance(only, list) else None)}
        if op == "request_grant":
            if self.door is None:
                raise Refused(503, "the Door is off")
            return self.door.request_grant(req)
        if op == "request_reveal":
            # turn 24: the agent asks the owner to look at an owned entry. It gets a request id; the value is drawn at
            # the Door, for the owner, after his tap. Nothing of the value ever comes back here.
            if self.door is None:
                raise Refused(503, "the Door is off")
            client = str(req.get("client", "jarvis"))
            if client not in self.tokens.values():
                raise Refused(400, "unknown client")
            import owned
            try:
                rid = self.owned.request(str(req.get("name", "")), clean_text(req.get("reason", "")), client)
            except owned.OwnedError as e:
                raise Refused(e.status, e.reason)
            return {"ok": True, "request": rid, "door": self.door.origin}
        if op == "card_propose":
            # turn 25: the agent may suggest a card's text. It stays a proposal until the owner accepts it at the Door;
            # no op reads a card back.
            return self.card_propose(req)
        if op == "reveal_status":
            return {"ok": True, "status": self.owned.status(req.get("request", ""))}  # open | shown | refused | unknown
        raise Refused(400, "unknown op")  # no op returns a value: an owned entry is shown at the Door only (turn 24)

    def owned_names(self):
        # turn 24: the names the agent may ask about (request_reveal), and nothing else: no note, no value
        return {"entries": [{"name": e["name"], "shown_today": e["shown_today"]} for e in self.owned.public()["entries"]]}

    def card_propose(self, req):
        import registry
        client = str(req.get("client", "jarvis"))
        if client not in self.tokens.values():
            raise Refused(400, "unknown client")
        try:
            pid = self.registry.propose(req.get("id"), req.get("fields"), client, req.get("reason"))
        except registry.CardError as e:
            raise Refused(e.status, e.reason)
        return {"ok": True, "proposal": pid}

    def registry_import(self, req):
        import registry
        try:
            return dict(self.registry.import_cards(req.get("cards"), "root", replace=req.get("replace") is True), ok=True)
        except registry.CardError as e:
            raise Refused(e.status, e.reason)

    def owned_import(self, req):
        import owned
        try:
            data = base64.b64decode(req.get("ciphertext", ""), validate=True)
            return self.owned.import_sealed(str(req.get("name", "")), req.get("note") or "", data, "root")
        except (ValueError, TypeError):
            raise Refused(400, "bad ciphertext")
        except owned.OwnedError as e:
            raise Refused(e.status, e.reason)

    def confirm(self, req, uid=None):
        hid = str(req.get("handle", ""))
        if not HANDLE_RE.match(hid):
            raise Refused(400, "not a handle")
        data = base64.b64decode(req.get("ciphertext", ""), validate=True)
        if not data.startswith(b"age-encryption.org/v1\n") or len(data) > 1_000_000:
            raise Refused(400, "not an age file")
        dest = os.path.join(self.vault.dir, hid + ".age")
        with self.vault.lock:
            if os.path.exists(dest):
                with open(dest, "rb") as f:
                    if hmac.compare_digest(f.read(), data):
                        return {"ok": True, "id": hid, "already": True}  # free: no quota
                raise Refused(409, "handle already in the vault with other content")
            self.confirm_quota(uid, len(data))
            fd, tmp = tempfile.mkstemp(dir=self.vault.dir, prefix=".in-")
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.chmod(tmp, 0o600)
            r = subprocess.run([self.cfg["age_bin"], "-d", "-i", self.cfg["key"], tmp], capture_output=True)
            if r.returncode != 0 or not r.stdout:
                os.remove(tmp)
                raise Refused(422, "does not open with the keeper key")
            check = (req.get("meta") or {}).get("check_sha256")
            if check and not hmac.compare_digest(hashlib.sha256(r.stdout).hexdigest(), str(check)):
                os.remove(tmp)
                raise Refused(422, "the spool file does not hold the value the caller found")
            del r  # the value is not kept
            os.replace(tmp, dest)
            idx = self.vault.index()
            meta = req.get("meta") or {}
            idx[hid] = {k: meta.get(k) for k in ("detector", "service_guess", "tier_guess", "source", "exposed_to_jarvis", "needs_rotation") if k in meta}
            idx[hid].update(created=utc_now(), confirmed_by="keeper")
            self.vault._save(self.vault.index_path, idx)
        self.vault.ledger("rpc", "confirm", hid, "ok")
        return {"ok": True, "id": hid}

    def confirm_quota(self, uid, size):
        """Turn 19: bytes of NEW vault entries per uid per UTC day (vault_new_mb_per_day). Counted for every new entry
        that is about to be opened (it also bounds the age runs); an "already" answer never reaches here. The refusal's
        reason starts with "quota", so the scrubber can tell it from a refusal of the value."""
        day = time.strftime("%Y-%m-%d", time.gmtime())
        with self.rate_lock:
            self.confirm_use = {k: v for k, v in self.confirm_use.items() if k[0] == day}
            used = self.confirm_use.setdefault((day, uid), [0, 0])
            if used[1] + size > self.cfg["vault_new_mb_per_day"] * 1024 * 1024:
                raise Refused(429, "quota: new vault bytes per day")
            used[0] += 1
            used[1] += size

    def attach(self, req, uid=None):
        """Turn 16: binding a value to a service decides where a key is used. From a uid in bind_uids (root by
        default) it binds at once, with the v1 rules below; from anyone else it becomes a request at the Door, where the
        page shows the value's detector class and length, never the value."""
        hid, service = str(req.get("handle", "")), str(req.get("service", ""))
        if not HANDLE_RE.match(hid) or service not in self.catalogue:
            raise Refused(400, "unknown handle or service")
        if uid not in self.cfg.get("bind_uids", [0]):
            idx = self.vault.index()
            if hid not in idx:
                raise Refused(404, "handle not in the vault")
            value = self.vault.decrypt(hid)
            fields = {"handle": hid, "service": service, "detector": idx[hid].get("detector") or "-", "length": len(value),
                      "format_ok": self._format_ok(value, self.catalogue[service]),
                      "replaces": bool(self.vault.bindings().get(service))}
            del value
            rid = self.programs.request("bind", fields, clean_text(req.get("reason")), self.cfg["door_pending_cap"])
            if rid is None:
                raise Refused(429, "too many open requests")
            return {"ok": True, "bound": False, "pending": rid, "door": self.cfg["door_origin"] if self.door else None}
        return self.bind(hid, service)

    def _format_ok(self, value, s):
        spans = [x for x in self.detect.detect(value, self.det) if x["rule"] in s.get("d2_rules", [])]
        return any(x["start"] == 0 and x["end"] == len(value) for x in spans)

    def bind_from_door(self, hid, service, by):
        """A passkey (or root's approve) bound this value to this service: tier, format and an existing binding are
        the architect's call, shown on the page before he signed."""
        if hid not in self.vault.index() or service not in self.catalogue:
            raise Refused(404, "handle or service gone")
        with self.vault.lock:
            b = self.vault.bindings()
            b[service] = hid
            self.vault._save(self.vault.bind_path, b)
        self.vault.cache.clear()
        self.vault.ledger("rpc", "bind", service, "ok", by)
        return {"ok": True, "service": service}

    def request_program(self, req):
        """The agent asks for a new program or a changed list. The page shows the change in plain words and the reason
        as "The agent says"; nothing changes until a passkey (or root) approves it."""
        name = str(req.get("name", ""))
        try:
            import programs as pm
            if not pm.NAME_RE.match(name):
                raise ValueError("a program name is 2-31 lower-case letters, digits or dashes")
            services, pin = self.programs.normalize(req.get("services"), req.get("pin"))
        except ValueError as e:
            raise Refused(400, str(e))
        op = "set" if name in self.programs.all() else "add"
        rid = self.programs.request("program", {"name": name, "op": op, "services": services, "pin": pin,
                                                "uid": self.cfg["allowed_uids"][0]}, clean_text(req.get("reason")),
                                    self.cfg["door_pending_cap"])
        if rid is None:
            raise Refused(429, "too many open requests")
        return {"ok": True, "request": rid, "door": self.cfg["door_origin"] if self.door else None}

    def program_admin(self, req):
        """Root's side of the same acts (`keeper-program`, for the day no passkey is enrolled)."""
        do, by = req.get("do"), "root"
        P = self.programs
        try:
            if do == "list":
                return {"ok": True, "programs": P.public()}
            if do == "requests":
                return {"ok": True, "requests": {k: v for k, v in P.requests().items() if v["status"] == "open"}}
            if do in ("add", "set", "remove", "suspend", "resume"):
                return P.change(do, str(req.get("name", "")), by, req.get("services"), req.get("pin"), req.get("uid"))
            if do in ("approve", "deny"):
                return self.decide_request(str(req.get("request", "")), do, by)
            if do == "bind":
                return self.bind_from_door(str(req.get("handle", "")), str(req.get("service", "")), by)
        except (ValueError, LookupError) as e:
            raise Refused(400, str(e))
        raise Refused(400, "unknown program_admin action")

    def decide_request(self, rid, do, by, expect=None):
        """Approve or deny one open request. `expect` (the Door's signed copy) must equal the request as it is now."""
        r = self.programs.requests().get(rid)
        if not r or r["status"] != "open":
            raise LookupError("no such open request")
        if expect is not None and {k: r.get(k) for k in expect} != expect:
            raise LookupError("the request changed after the challenge")
        if do == "deny":
            self.programs.close_request(rid, "denied")
            self.vault.ledger("program", "deny", rid, by)
            return {"ok": True}
        if r["kind"] == "bind":
            out = self.bind_from_door(r["handle"], r["service"], by)
        else:
            out = self.programs.change(r["op"], r["name"], by, r["services"], r.get("pin"), r.get("uid"))
        self.programs.close_request(rid, "approved")
        return out

    def bind(self, hid, service):
        s = self.catalogue[service]
        if s.get("tier") != "A":
            raise Refused(403, "tier B: needs a tap in the Door, which v1 does not have")
        if hid not in self.vault.index():
            raise Refused(404, "handle not in the vault")
        value = self.vault.decrypt(hid)
        if not self._format_ok(value, s):
            raise Refused(403, "the value does not pass this service's format check: attaching it needs a tap")
        # turn 14 (attack review): a service already bound to ANOTHER value is not rebound from the socket: uid 1000 could
        # otherwise swap the architect's key for one of its own (an account it reads). The same value again is a no-op; a real
        # change of key is root's (import_env.py). Compared before the lock (decrypt takes it), re-checked inside.
        old = self.vault.bindings().get(service)
        if old and old != hid and self.vault.decrypt(old) != value:
            del value
            self.vault.ledger("rpc", "attach", service, "refused", "rebind")
            raise Refused(409, "this service is bound to another value: changing it is root's (import)")
        with self.vault.lock:
            b = self.vault.bindings()
            if b.get(service) != old:
                raise Refused(409, "the binding changed meanwhile: try again")
            b[service] = hid
            self.vault._save(self.vault.bind_path, b)
        self.vault.cache.pop(hid, None)
        self.vault.ledger("rpc", "attach", service, "ok")
        return {"ok": True, "service": service}

    # ------------------------------------------------------------------ proxy
    def refusal(self, key, fields):
        """Turn 19: at most one ledger line per (kind, caller, operation, reason) per minute. The first refusal is
        written at once; the next line for the same key, a minute or more later, says how many were left out between
        ("+N same"). On 2026-11-29 one quota wrote 4,942 refusal lines in 14 minutes."""
        now = self.monotonic()
        with self.rate_lock:
            seen = self.refusals.get(key)
            if seen and now - seen[0] < 60:
                seen[1] += 1
                return
            skipped = seen[1] if seen else 0
            self.refusals[key] = [now, 0]
            if len(self.refusals) > 1000:  # stale keys
                self.refusals = {k: v for k, v in self.refusals.items() if now - v[0] < 60}
        self.vault.ledger(*(tuple(fields) + (("+%d same" % skipped,) if skipped else ())))

    def who(self, token):
        """-> (name, program record or None). A legacy client token (client-tokens) first, then a program's."""
        client = None
        for t, name in self.tokens.items():
            if token and hmac.compare_digest(t.encode(), token.encode()):
                client = name
        if client is not None:
            return client, None
        hit = self.programs.resolve(token)
        if hit is None:
            raise Refused(401, "unknown client")
        return hit

    def check(self, method, raw_path, token, peer=None):
        client, prog = self.who(token)
        path = raw_path.split("?", 1)[0]
        m = re.match(r"^/([a-z][a-z0-9-]{0,40})(/.*)$", path)
        if not m or m.group(1) not in self.catalogue:
            raise Refused(404, "unknown service")
        service, rest = m.group(1), m.group(2)
        s = self.catalogue[service]
        if s.get("tier") != "A" and self.door is None:
            raise Refused(403, "tier B: needs a grant from the Door, which is off")
        pat, route_query = route_match(method, rest, s)
        query_check(raw_path.split("?", 1)[1] if "?" in raw_path else None,
                    route_query if route_query is not None else s.get("query"))
        prog_max = self.programs.allow(client, prog, service, method, pat, peer) if prog is not None else None
        if s.get("tier") != "A":
            self.door.authorize(client, service, method, pat)  # a grant covers it, or a pending request + 403
        vid = self.vault.bindings().get(service)
        if not vid:
            raise Refused(503, "no secret bound to this service")
        with self.rate_lock:
            now = self.monotonic()
            win = [t for t in self.rate.get(service, []) if now - t < 60]
            if len(win) >= s.get("rate_per_min", 60):
                raise Refused(429, "rate limit")
            if prog is not None and prog_max is not None:
                self.daily.take("%s/%s" % (client, service), prog_max)  # the program's own ceiling (turn 16)
            self.daily.take(service, daily_max(s))
            win.append(now)
            self.rate[service] = win
        self.publish_liveness()  # the day's count, for status readers without the socket
        return client, service, s, pat, rest + ("?" + raw_path.split("?", 1)[1] if "?" in raw_path else ""), vid

    # ------------------------------------------------------------------ probe (turn 08)
    def _get(self, s, path, with_key, vid):
        """One GET to the service's own host at its probe path. -> (HTTP status, the first 64 KB of the body), or
        (None, b"") on a network error. The caller searches the body for the probe's markers and drops it."""
        headers = dict(s.get("probe", {}).get("headers") or {})
        if with_key:
            value = self.vault.decrypt(vid)
            headers[s["header"]] = s["template"].replace("{key}", value)
            del value
        ctx = ssl.create_default_context(cafile=self.cfg["cafile"]) if self.cfg["cafile"] else ssl.create_default_context()
        try:
            conn = http.client.HTTPSConnection(s["host"], timeout=30, context=ctx)
            conn.request("GET", path, headers=headers)
            r = conn.getresponse()
            body = r.read(65536)
            conn.close()
            return r.status, body
        except (OSError, http.client.HTTPException, ssl.SSLError):
            return None, b""

    def liveness(self):
        """service -> {liveness, checked_at, probe_status, calls_today, daily_max} for every bound service. Status codes
        and counts only (calls_today since turn 10: forwarded calls this UTC day)."""
        idx = self.vault.index()
        out = {}
        for service, vid in sorted(self.vault.bindings().items()):
            if service.startswith("ssh:"):
                continue
            e = idx.get(vid) or {}
            out[service] = {k: e.get(k) for k in ("liveness", "checked_at", "probe_status")}
            if not out[service]["liveness"]:
                out[service]["liveness"] = "unchecked"
            out[service].update(calls_today=self.daily.count(service), daily_max=daily_max(self.catalogue.get(service) or {}))
        return out

    def publish_liveness(self):
        """Write the liveness map to cfg liveness_file (0644, atomic). A missing directory is reported, not fatal."""
        path = self.cfg.get("liveness_file")
        if not path:
            return
        try:
            live = self.liveness()  # rolls the day's counter first, so "day" below is the day the counts belong to
            scrubber = self.heartbeat.public() if self.heartbeat else None  # turn 11: names and counts only
            body = json.dumps({"written": utc_now(), "day": self.daily.day, "services": live, "scrubber": scrubber}, indent=1,
                              sort_keys=True) + "\n"
            tmp = path + ".tmp"
            with self.publish_lock:  # since turn 10 every forwarded call publishes, and since turn 11 the heartbeat thread
                with open(tmp, "w", encoding="utf-8") as f:
                    f.write(body)
                os.chmod(tmp, 0o644)
                os.replace(tmp, path)
        except OSError as e:
            sys.stderr.write("keeperd: could not write %s (%s)\n" % (path, e.strerror))

    def probe(self, only=None):
        """Which bound keys are alive. Per service: one GET with the key and the same GET without any key (a control,
        carrying nothing secret); the verdict is probe_verdict's. The probe path is the catalogue's `probe.path`, written
        by root: since turn 10 it may lie outside the proxy's paths (DeepInfra's only key-checking free GET does), but it
        is always a GET and never a credential endpoint; a client cannot choose it.
        Tier B is not probed (v1 refuses its use). Results go to the index (liveness, checked_at, probe_status) and the
        ledger. Status codes only: no body, no value."""
        out = {}
        binds = self.vault.bindings()
        idx = self.vault.index()
        for service in sorted(binds):
            if only and service not in only or service.startswith("ssh:"):
                continue
            s = self.catalogue.get(service)
            vid = binds[service]
            if not s:
                out[service] = {"liveness": "unknown", "why": "not in the catalogue"}
                continue
            if s.get("tier") != "A":
                out[service] = {"liveness": "not_probed", "why": "tier B"}
                continue
            if s.get("inject") == "form":  # 2026-11-29: its only route is a POST that mints new credentials
                out[service] = {"liveness": "unknown", "why": "form service: no probe"}
                continue
            p = s.get("probe") or {}
            path = p.get("path") or ""
            bare = path.split("?", 1)[0]
            if not bare.startswith("/") or "GET" not in s["methods"] or BAD_PATH.search(bare) or CREDENTIAL_PATH.search(bare):
                out[service] = {"liveness": "unknown", "why": "no probe path, or it names a credential endpoint"}
                continue
            keyed, kbody = self._get(s, path, True, vid)
            control, cbody = self._get(s, path, False, vid)
            live = probe_verdict(p, keyed, kbody, control, cbody)
            del kbody, cbody
            out[service] = {"liveness": live, "status": keyed, "control": control}
            with self.vault.lock:
                idx = self.vault.index()
                if vid in idx:
                    idx[vid].update(liveness=live, checked_at=utc_now(), probe_status=keyed)
                    self.vault._save(self.vault.index_path, idx)
            self.vault.ledger("probe", service, keyed, control, live)
        self.publish_liveness()
        return out

    def start(self):
        keeper = self
        try:
            import heartbeat  # beside this file in /opt/keeper and in the source tree
            self.heartbeat = heartbeat.Heartbeat(self, Refused).start()
        except ImportError:
            sys.stderr.write("keeperd: heartbeat.py missing beside keeperd.py: no watch on the scrubber\n")

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            server_version = "keeper"

            def log_message(self, *a):  # the default logs the request line, which carries the query string
                pass

            def peer(self):
                """Turn 16: on the unix socket, what the keeper can see of the caller (keeper/programs.py evidence)."""
                if self.server is not getattr(keeper, "uhttp", None):
                    return {"via": "tcp"}
                pid, uid, _ = struct.unpack("3i", self.connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
                import programs as pm
                return dict(pm.evidence(pid), via="unix", uid=uid)

            def evidence(self):
                import programs as pm
                return pm.evidence_text(self._peer)

            def refuse(self, e, client="-", service="-"):
                body = json.dumps(dict(e.extra, error=e.reason)).encode()
                self.send_response(e.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
                keeper.refusal(("http", client, service, e.reason),
                               ("http", client, service, self.command, "-", e.status, 0, e.reason, self.evidence()))

            def answer(self, obj):
                body = json.dumps(obj).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

            def handle_any(self):
                if self.path == "/healthz" and self.command in ("GET", "HEAD"):
                    # turn 10: liveness for keeper-status.sh. No token, no body, no ledger line (a token-less ping left
                    # `401 unknown client` lines that read like an intruder)
                    self.send_response(200)
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return
                client = service = "-"
                self._peer = {"via": "tcp"}
                try:
                    self._peer = self.peer()
                    if self.path == "/whoami" and self.command == "GET":
                        # turn 16: which identity a token is, for switch-consumer.py's check. Names only.
                        client, prog = keeper.who(self.headers.get("X-Keeper-Client"))
                        keeper.vault.ledger("http", client, "-", "GET", "/whoami", 200, 0, "-", self.evidence())
                        return self.answer({"client": client, "program": prog is not None,
                                            "status": prog.get("status") if prog else "legacy",
                                            "services": sorted(prog["services"]) if prog else "every tier A service"})
                    client, service, s, pat, upstream_path, vid = keeper.check(self.command, self.path, self.headers.get("X-Keeper-Client"), self._peer)
                    if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
                        raise Refused(411, "send a Content-Length body")
                    n = int(self.headers.get("Content-Length") or 0)
                    if n < 0 or n > keeper.cfg["max_body_mb"] * 1024 * 1024:
                        raise Refused(413, "body too large")
                    form = s.get("inject") == "form"  # 2026-11-29: the key goes into one body field, not a header
                    if form:
                        if n > FORM_MAX_BYTES:
                            raise Refused(413, "form body too large")
                        if (self.headers.get("Content-Encoding") or "identity").strip().lower() != "identity":
                            raise Refused(415, "an encoded form body cannot be checked")
                        raw = self.rfile.read(n) if n else b""
                        if len(raw) != n:
                            raise Refused(400, "the body is shorter than its Content-Length")
                        pairs = form_fields(raw, self.headers.get("Content-Type"), s)
                        del raw
                    body = LimitedBody(self.rfile, n) if n and not form else None
                    value = keeper.vault.decrypt(vid)
                    if any(c in value for c in "\r\n"):
                        raise Refused(500, "vault value is not a header value")
                    drop = {"content-type", "content-encoding"} if form else {s["header"].lower()}  # the keeper sets them
                    headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP and k.lower() != "authorization"
                               and k.lower() not in drop}
                    if form:
                        body = form_body(pairs, s, value)
                        n = len(body)
                        headers["Content-Type"] = "application/x-www-form-urlencoded"
                    else:
                        headers[s["header"]] = s["template"].replace("{key}", value)
                    headers["Accept-Encoding"] = "identity"  # turn 14: a compressed echo of the key could not be masked
                    mask = KeyMask(value)
                    del value
                    if body is not None:
                        headers["Content-Length"] = str(n)
                    host = s["host"]
                    ctx = ssl.create_default_context(cafile=keeper.cfg["cafile"]) if keeper.cfg["cafile"] else ssl.create_default_context()
                    conn = http.client.HTTPSConnection(host, timeout=keeper.cfg["upstream_timeout"], context=ctx, blocksize=65536)
                    conn.request(self.command, upstream_path, body=body, headers=headers)
                    resp = conn.getresponse()
                    self.send_response(resp.status)
                    length = resp.getheader("Content-Length")
                    for k, v in resp.getheaders():
                        if k.lower() in HOP:
                            continue
                        if mask.found_in(v):  # a response header that carries the key (any form) is dropped
                            mask.hits += 1
                            continue
                        self.send_header(k, v)  # a Location is passed back unchanged and never followed
                    self.send_header("Connection", "close")
                    if length is not None:
                        self.send_header("Content-Length", length)
                    else:
                        self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    sent = 0
                    while True:
                        raw = resp.read1(65536)  # whatever has arrived: an SSE event is forwarded at once
                        chunk = mask.feed(raw) if raw else mask.flush()
                        if not chunk:
                            if not raw:
                                break
                            continue
                        sent += len(chunk)
                        if length is not None:
                            self.wfile.write(chunk)
                        else:
                            self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                        self.wfile.flush()
                    if length is None:
                        self.wfile.write(b"0\r\n\r\n")
                    conn.close()
                    keeper.vault.ledger("http", client, service, self.command, pat, resp.status, sent,
                                        "key echo masked x%d" % mask.hits if mask.hits else "-", self.evidence())
                    del mask
                except Refused as e:
                    self.refuse(e, client, service)
                except (OSError, http.client.HTTPException, ssl.SSLError) as e:
                    self.refuse(Refused(502, "upstream error " + e.__class__.__name__), client, service)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = handle_any

        class Threading(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        self.http = Threading((self.cfg["proxy_host"], self.cfg["proxy_port"]), Handler)
        self.port = self.http.server_address[1]
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

        class UThreading(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
            daemon_threads = True

        # turn 16: the same proxy on a unix socket. The loopback port stays for consumers that need an http:// base
        # (the gateway's providers); a program held to the unix socket ("pin") can only be used here.
        self.uhttp = None
        up = self.cfg.get("proxy_socket")
        if up:
            if os.path.exists(up):
                os.remove(up)
            self.uhttp = UThreading(up, Handler)
            os.chmod(up, 0o660)
            if self.cfg.get("socket_group"):
                import grp
                os.chown(up, -1, grp.getgrnam(self.cfg["socket_group"]).gr_gid)
            threading.Thread(target=self.uhttp.serve_forever, daemon=True).start()

        sock_path = self.cfg["socket"]
        if os.path.exists(sock_path):
            os.remove(sock_path)
        self.unix = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.unix.bind(sock_path)
        os.chmod(sock_path, 0o660)
        if self.cfg.get("socket_group"):
            import grp
            os.chown(sock_path, -1, grp.getgrnam(self.cfg["socket_group"]).gr_gid)
        import sockacl  # beside this file; load_detectors put HERE on sys.path (python3 -I does not)
        sockacl.grant(sock_path, self.cfg["allowed_uids"], self.cfg.get("setfacl_bin"))
        if self.uhttp:
            sockacl.grant(up, self.cfg["allowed_uids"], self.cfg.get("setfacl_bin"))
        self.unix.listen(16)
        threading.Thread(target=self._serve_unix, daemon=True).start()
        self.publish_liveness()
        if self.cfg.get("door_enabled"):
            import door  # beside this file in /opt/keeper and in the source tree
            self.door = door.Door(self).start()
        if self.cfg.get("ssh_enabled"):
            import ssh_agent  # beside this file in /opt/keeper and in the source tree
            self.ssh = ssh_agent.SshAgent(self.cfg, self.vault, self.ssh_keys, lambda uid: uid in self.cfg["allowed_uids"]).start()
            if self.door:
                self.door.reload_ssh()  # turn 12: active Tier B ssh grants come back with the time they have left
        return self

    def _serve_unix(self):
        while True:
            try:
                conn, _ = self.unix.accept()
            except OSError:
                return
            threading.Thread(target=self._one, args=(conn,), daemon=True).start()

    def _one(self, conn):
        with conn:
            try:
                pid, uid, gid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
                buf = b""
                while not buf.endswith(b"\n") and len(buf) < 2_000_000:
                    part = conn.recv(65536)
                    if not part:
                        break
                    buf += part
                try:
                    out = self.rpc(json.loads(buf), uid, pid)
                except Refused as e:
                    out = {"ok": False, "status": e.status, "error": e.reason}
                    op = str((json.loads(buf) if buf else {}).get("op", "-"))[:20] if buf.strip().startswith(b"{") else "-"
                    self.refusal(("rpc", "uid %d" % uid, op if re.match(r"^[a-z_]{1,20}$", op) else "-", e.reason),
                                 ("rpc", "refused", e.status, e.reason, "uid %d" % uid, op))
                except (ValueError, KeyError, TypeError):
                    out = {"ok": False, "status": 400, "error": "bad request"}
                conn.sendall((json.dumps(out) + "\n").encode())
            except OSError:
                pass

    def stop(self):
        try:
            self.http.shutdown()
            self.http.server_close()
            if self.uhttp:
                self.uhttp.shutdown()
                self.uhttp.server_close()
        finally:
            self.unix.close()
            if self.ssh:
                self.ssh.stop()
            if self.door:
                self.door.stop()


def main(argv=None):
    ap = argparse.ArgumentParser(description="Secret Keeper daemon v1")
    ap.add_argument("--config", default="/etc/keeper/keeperd.json")
    ap.add_argument("cmd", nargs="?", choices=["serve", "probe", "check-config"], default="serve",
                    help="probe: check which bound keys are alive, print status codes, exit (run as the keeper user)")
    ap.add_argument("services", nargs="*")
    a = ap.parse_args(argv)
    if a.cmd == "check-config":
        # turn 19: the same checks as a start (keys, types, catalogue, token file, programs), and nothing is started
        try:
            Keeper(load_config(a.config))
        except SystemExit as e:
            print("config REFUSED: %s" % e)
            return 1
        except Exception as e:  # noqa: BLE001 - any reason a start would die on
            print("config REFUSED: %s: %s" % (e.__class__.__name__, e))
            return 1
        print("config ok: %s" % a.config)
        return 0
    if a.cmd == "probe":
        res = Keeper(load_config(a.config)).probe(a.services or None)
        for service, r in res.items():
            print("%-16s %-11s keyed=%s control=%s %s" % (service, r["liveness"], r.get("status", "-"), r.get("control", "-"), r.get("why", "")))
        return 0
    k = Keeper(load_config(a.config)).start()
    sys.stderr.write("keeperd: listening (proxy 127.0.0.1:%d, socket %s); %d services in the catalogue\n" % (k.port, k.cfg["socket"], len(k.catalogue)))
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        k.stop()


if __name__ == "__main__":
    sys.exit(main())
