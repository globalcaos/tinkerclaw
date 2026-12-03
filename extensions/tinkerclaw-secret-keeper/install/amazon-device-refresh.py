#!/usr/bin/env python3
"""Mint fresh amazon.es website cookies through the Secret Keeper, without ever holding the device refresh token.

FOR: the refresher of skill amazon-account (~/.config/jarvis/amazon-es.refresh runs it on SESSION_EXPIRED or
     NO_SESSION, then the skill retries once). The same exchange as audible's auth.refresh_website_cookies (audible
     0.13.1), but the refresh token stays in the keeper's vault: this script sends the other form fields to the keeper's
     proxy, service `amazon-device`, and the keeper adds the token itself (keeperd.py, "inject": "form").
     Python standard library only: no venv, no audible.
DERIVED: 2026-11-29, from ~/.local/share/jarvis/amazon-device/refresh.py (same session-file shape).
CHANGE: KEEPER_PROXY (default http://127.0.0.1:18921, loopback http only), KEEPER_TOKEN_FILE (default
     /var/lib/keeper-programs/amazon-device.token: the program's own token, readable by this uid through its ACL),
     AMAZON_SESSION_FILE (default ~/.config/jarvis/amazon-es.session.json, rewritten atomically, 0600).
Prints cookie NAMES and counts only, never a value. Exit 0 refreshed; 2 the keeper refused or is down; 3 Amazon
refused or answered without cookies; 4 a local file is missing or unreadable.
"""
import http.client
import json
import os
import re
import sys
import tempfile
import time
import urllib.parse

APP_VERSION = "4.60"  # audible/_device.py (audible 0.13.1): what the device registration and its exchange send
FIELDS = {"app_name": "Audible", "app_version": APP_VERSION, "requested_token_type": "auth_cookies",
          "source_token_type": "refresh_token", "domain": ".amazon.es"}
PATH = "/amazon-device/ap/exchangetoken/cookies"
CODE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")


def fail(code, msg):
    sys.stderr.write("amazon-device-refresh: %s\n" % msg)
    return code


def refusal(status, data):
    """-> (exit code, text) for a non-200 answer. The keeper refuses with {"error": <fixed text>}; Amazon answers with
    {"response": {"error": {"code": ...}}}. Only the keeper's fixed text or a plain error code is shown."""
    try:
        d = json.loads(data)
    except ValueError:
        d = None
    if isinstance(d, dict) and isinstance(d.get("error"), str):
        return 2, "the keeper answered %d: %s" % (status, d["error"][:200])
    code = None
    if isinstance(d, dict):
        e = (d.get("response") or {}).get("error") if isinstance(d.get("response"), dict) else None
        code = e.get("code") if isinstance(e, dict) else None
    shown = code if isinstance(code, str) and CODE_RE.match(code) else "-"
    return 3, "Amazon answered %d (error code %s): if it says the token is invalid, the device was removed; sign in again (README)" % (status, shown)


def main():
    proxy = urllib.parse.urlsplit(os.environ.get("KEEPER_PROXY") or "http://127.0.0.1:18921")
    if proxy.scheme != "http" or proxy.hostname not in ("127.0.0.1", "localhost", "::1"):
        return fail(4, "KEEPER_PROXY must be http on the loopback address")
    tok_file = os.environ.get("KEEPER_TOKEN_FILE") or "/var/lib/keeper-programs/amazon-device.token"
    session = os.environ.get("AMAZON_SESSION_FILE") or os.path.expanduser("~/.config/jarvis/amazon-es.session.json")
    try:
        with open(tok_file, encoding="utf-8") as f:
            token = f.read().strip()
    except OSError as e:
        return fail(4, "cannot read the program token file %s (%s)" % (tok_file, e.strerror))
    if not token:
        return fail(4, "the program token file %s is empty" % tok_file)
    try:
        with open(session, encoding="utf-8") as f:
            old = json.load(f)
        ua = old["userAgent"]
    except (OSError, ValueError, KeyError, TypeError):
        return fail(4, "cannot read the userAgent of the session file %s" % session)
    try:
        c = http.client.HTTPConnection(proxy.hostname, proxy.port or 80, timeout=60)
        c.request("POST", PATH, body=urllib.parse.urlencode(FIELDS).encode("ascii"),
                  headers={"X-Keeper-Client": token, "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"})
        r = c.getresponse()
        data = r.read(1_000_000)
        c.close()
    except (OSError, http.client.HTTPException) as e:
        return fail(2, "the keeper proxy did not answer (%s)" % e.__class__.__name__)
    finally:
        token = None
    if r.status != 200:
        return fail(*refusal(r.status, data))
    try:
        raw = json.loads(data)["response"]["tokens"]["cookies"]
        cookies = {}
        for per_domain in raw.values():
            for ck in per_domain:
                cookies[ck["Name"]] = ck["Value"].replace('"', "")
    except (ValueError, KeyError, TypeError, AttributeError):
        return fail(3, "Amazon answered 200 without the cookie list")
    if not cookies:
        return fail(3, "Amazon answered 200 with no cookie")
    new = {"capturedAt": time.strftime("%Y-%m-%dT%H:%M:%S"), "userAgent": ua, "source": "device-keeper",
           "cookies": [{"name": n, "value": v, "domain": ".amazon.es", "path": "/", "expires": 0, "httpOnly": True, "secure": True}
                       for n, v in cookies.items()]}
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(session)), prefix=".amazon-session-")  # 0600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(new, f, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, session)
    except OSError as e:
        try:
            os.remove(tmp)
        except OSError:
            pass
        return fail(4, "cannot write the session file %s (%s)" % (session, e.strerror))
    print("refreshed through the keeper: %d cookies: %s" % (len(cookies), ", ".join(sorted(cookies))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
