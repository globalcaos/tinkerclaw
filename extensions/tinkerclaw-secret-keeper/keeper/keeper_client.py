"""Client of the keeper daemon (turn 07). Standard library. No call returns a secret value.

FOR: the scrubber's take-over of adoptions (`confirm`), binding a handle to a service (`attach`), the proxy base URL
     of a service for the `http` verb. DERIVED: keeperd.py. CHANGE: moving the keeper to another machine changes
     SOCKET / the proxy address here (or in KEEPER_SOCKET / KEEPER_PROXY), nothing else.
"""
import base64
import json
import os
import socket

SOCKET = os.environ.get("KEEPER_SOCKET", "/run/keeper/keeper.sock")
PROXY = os.environ.get("KEEPER_PROXY", "http://127.0.0.1:18921")


class KeeperError(Exception):
    pass


def available(sock=None):
    return os.path.exists(sock or SOCKET)


def call(req, sock=None, timeout=30):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(sock or SOCKET)
        s.sendall((json.dumps(req) + "\n").encode())
        buf = b""
        while not buf.endswith(b"\n"):
            part = s.recv(65536)
            if not part:
                break
            buf += part
    finally:
        s.close()
    out = json.loads(buf or b"{}")
    if not out.get("ok"):
        raise KeeperError("%s %s" % (out.get("status", "?"), out.get("error", "no answer")))
    return out


def status(sock=None):
    return call({"op": "status"}, sock)


def confirm(handle, spool_file, meta=None, sock=None):
    """Hand the keeper an adoption written to the spool. True once the keeper has it in its vault."""
    with open(spool_file, "rb") as f:
        data = f.read()
    return call({"op": "confirm", "handle": handle, "ciphertext": base64.b64encode(data).decode(), "meta": meta or {}}, sock)["ok"]


def attach(handle, service, sock=None):
    return call({"op": "attach", "handle": handle, "service": service}, sock)["ok"]


def proxy_base(service, proxy=None):
    """Base URL for the `http` verb: send the request there with the X-Keeper-Client header; the keeper adds the key."""
    return "%s/%s" % ((proxy or PROXY).rstrip("/"), service)


def keeper_route(service, env=None, program=None):
    """The route for a service switched to the keeper (turn 08): {"base", "headers"} when `service` is listed in
    KEEPER_SERVICES and KEEPER_PROXY and KEEPER_CLIENT_TOKEN are set, else None (the caller keeps its direct path).
    Turn 16: with `program`, its own token KEEPER_TOKEN_<PROGRAM> is used when set, else the shared one."""
    env = os.environ if env is None else env
    services = [x.strip() for x in env.get("KEEPER_SERVICES", "").split(",")]
    own = env.get("KEEPER_TOKEN_" + program.upper().replace("-", "_"), "").strip() if program else ""
    proxy, token = env.get("KEEPER_PROXY", "").strip(), own or env.get("KEEPER_CLIENT_TOKEN", "").strip()
    if service not in services or not proxy or not token:
        return None
    return {"base": "%s/%s" % (proxy.rstrip("/"), service), "headers": {"X-Keeper-Client": token}}
