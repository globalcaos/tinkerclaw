"""POSIX ACL grants on the keeper's sockets (turn 10).

FOR: a process whose uid is in `allowed_uids` opens keeper.sock and ssh-agent.sock even when it got its groups before
     `keeper-clients` existed (the gateway, the timers, every chat worker): no new login and no reboot. The group stays
     as it was; the real gate is still the SO_PEERCRED uid check in keeperd.py and ssh_agent.py.
DERIVED: 2026-11-28, from the live run of turn 09 (both sockets 0660 keeper:keeper-clients, unreachable by every
     service started before the group). The keeper owns its sockets, so setting an ACL needs no root. /run is tmpfs,
     which takes POSIX ACLs on this kernel (checked on scratch).
CHANGE: `setfacl_bin` in keeperd.json (empty = no ACL, the group alone).
"""
import os
import subprocess
import sys


def grant(path, uids, setfacl_bin):
    """u:<uid>:rw on the socket for each allowed uid, and u:<uid>:x on its folder when the folder does not already let
    others through. -> True when every entry was set. A failure is reported on stderr, never fatal: the group works."""
    if not setfacl_bin or not uids:
        return False
    uids = [int(u) for u in uids]
    cmds = [[setfacl_bin, "-m", ",".join("u:%d:rw" % u for u in uids), path]]
    folder = os.path.dirname(os.path.abspath(path))
    if not os.stat(folder).st_mode & 0o001:
        cmds.append([setfacl_bin, "-m", ",".join("u:%d:x" % u for u in uids), folder])
    ok = True
    for cmd in cmds:
        try:
            failed = subprocess.run(cmd, capture_output=True).returncode != 0
        except OSError:
            failed = True
        if failed:
            ok = False
            sys.stderr.write("keeperd: could not grant the allowed uids on %s by ACL; only the socket group can connect\n" % cmd[-1])
    return ok
