#!/usr/bin/env python3
"""keeper-program: root's side of the program acts (turn 16), for the day no passkey is enrolled ("the root password
at hand"). It talks to the running keeper over its socket; the keeper accepts `program_admin` from uid 0 only.

RUN (as root, from the root-owned copy): python3 -I /opt/keeper/keeper-program.py <command> ...
  list                                         programs, their lists and states (no token, no hash)
  requests                                     open requests from the agent (program and bind)
  add NAME --route SERVICE "METHOD /pattern" [--route ...] [--daily SERVICE N] [--uid UID] [--pin-unit UNIT] [--pin-cmd SHA256]
  set NAME ... (the same options: the new, whole list)
  suspend NAME | resume NAME | remove NAME     (remove ends its token at once and deletes the token file)
  approve REQUEST | deny REQUEST               an open request, exactly as the agent sent it
  bind HANDLE SERVICE                          bind a vault value to a service (the value is never shown)
Prints names and the token file's path, never a token.
"""
import argparse
import json
import os
import socket
import sys


def call(sock, req):
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(30)
    s.connect(sock)
    s.sendall((json.dumps(req) + "\n").encode())
    buf = b""
    while not buf.endswith(b"\n"):
        part = s.recv(65536)
        if not part:
            break
        buf += part
    s.close()
    return json.loads(buf)


def services_from(a):
    out = {}
    for service, route in a.route or []:
        out.setdefault(service, {"routes": [], "daily_max": None})["routes"].append(route)
    for service, n in a.daily or []:
        if service not in out:
            raise SystemExit("--daily %s: that service has no --route" % service)
        out[service]["daily_max"] = int(n)
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--socket", default=os.environ.get("KEEPER_SOCKET", "/run/keeper/keeper.sock"))
    ap.add_argument("cmd", choices=["list", "requests", "add", "set", "suspend", "resume", "remove", "approve", "deny", "bind"])
    ap.add_argument("args", nargs="*")
    ap.add_argument("--route", nargs=2, action="append", metavar=("SERVICE", "ROUTE"))
    ap.add_argument("--daily", nargs=2, action="append", metavar=("SERVICE", "N"))
    ap.add_argument("--uid", type=int)
    ap.add_argument("--pin-unit")
    ap.add_argument("--pin-cmd")
    a = ap.parse_args(argv)
    req = {"op": "program_admin", "do": a.cmd}
    need = {"add": 1, "set": 1, "suspend": 1, "resume": 1, "remove": 1, "approve": 1, "deny": 1, "bind": 2}.get(a.cmd, 0)
    if len(a.args) != need:
        ap.error("%s takes %d argument(s)" % (a.cmd, need))
    if a.cmd in ("add", "set", "suspend", "resume", "remove"):
        req["name"] = a.args[0]
    if a.cmd in ("add", "set"):
        req["services"] = services_from(a)
        if a.uid is not None:
            req["uid"] = a.uid
        pin = {k: v for k, v in (("unit", a.pin_unit), ("cmd_sha256", a.pin_cmd)) if v}
        if pin:
            req["pin"] = pin
    if a.cmd in ("approve", "deny"):
        req["request"] = a.args[0]
    if a.cmd == "bind":
        req["handle"], req["service"] = a.args
    out = call(a.socket, req)
    print(json.dumps(out, indent=1, sort_keys=True))
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
