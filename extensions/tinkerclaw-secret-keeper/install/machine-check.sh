#!/bin/bash
# Secret Keeper next-machine check: is THIS user locked out of the vault? Run it as the agent's user, never as root.
#
# FOR: the planned layout where the agent's user has no administrator rights, the vault user's files and processes are
#      closed to it, and the only way in is the gateway, which runs as another user. The script says whether that
#      holds on this machine, so the move can be accepted on evidence instead of on a reading of the install notes.
# What it does: eleven checks, one line each, "PASS <id> <reason>" or "FAIL <id> <reason>", then a SUMMARY line.
#   Exit 0 only when every check passes; 1 when any fails; 2 on a usage error.
#   1 no sudo           in no sudo/wheel/admin group, and `sudo -n -l` (the listing, the only sudo call made) refuses
#   2 no root-equal group  docker, lxd, lxc, incus(-admin), disk, shadow, kmem, libvirt, sudo, wheel, root; and the
#                        docker and containerd sockets not writable
#   3 nothing root runs is writable  system units that run as root (Exec* lines: programs and existing absolute
#                        arguments), root lines in /etc/crontab and /etc/cron.d, the files in /etc/cron.{hourly,..};
#                        each file, its resolved target and every parent folder; plus the unit and cron folders
#   4 vault files closed /var/lib/keeper, /var/lib/keeper-pwcheck: cannot list, no known file opens; and
#                        /etc/keeper/client-tokens does not open (the other files there are root's public settings)
#   5 vault processes closed  every process of the vault user refuses kill -0, /proc/PID/environ and /proc/PID/mem
#   6 keeper socket refuses me    connect and close, nothing sent
#   7 keeper socket accepts the gateway's user (mode, group, ACL by getfacl, and the folders above it)
#   8 the gateway's user is not me (--gateway-user, else the owner of the running gateway process)
#   9 I am not the Tailscale operator (the operator can repoint the served keeper page)
#  10 the keeper page's port cannot be taken by me while the keeper is down (privileged port or an enabled .socket)
#  11 the password helper socket refuses me
# Strictly read-only: it writes nothing, sends nothing to the keeper, never prints file contents. A check that cannot
# be established is a FAIL, never a PASS.
# TEST MODE: every location and program can be replaced by a MACHINE_CHECK_* variable (see --help). When any is set
# the first line and the summary say TEST MODE, so a faked run cannot pass for a real one.
# Usage: machine-check.sh [--gateway-user NAME] [--door-port N]
set -u
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export LC_ALL=C

usage() {
  cat <<'EOF'
usage: machine-check.sh [--gateway-user NAME] [--door-port N]
  --gateway-user NAME   the gateway's user (default: the owner of the running gateway process)
  --door-port N         the keeper page's local port (default 18922)
Test overrides (any of them set = TEST MODE):
  MACHINE_CHECK_ROOT         prefix for every file path (/etc, /run, /var, unit and cron folders)
  MACHINE_CHECK_PROC         the proc folder (default /proc)
  MACHINE_CHECK_ID           program used in place of id (-u, -un, -G, -Gn)
  MACHINE_CHECK_PASSWD       passwd-format file in place of the account database
  MACHINE_CHECK_GROUP        group-format file in place of the group database
  MACHINE_CHECK_SUDO         program used in place of sudo (called only as: -n -l)
  MACHINE_CHECK_TAILSCALE    program used in place of tailscale (called only as: debug prefs)
  MACHINE_CHECK_GETFACL      program used in place of getfacl (called as: -n -p PATH)
  MACHINE_CHECK_PORT_START   value of net.ipv4.ip_unprivileged_port_start
  MACHINE_CHECK_KEEPER_SOCK  keeper socket path (default /run/keeper/keeper.sock)
  MACHINE_CHECK_PWCHECK_SOCK password helper socket path (default /run/keeper-pwcheck.sock)
  MACHINE_CHECK_VAULT_USER   the vault's user (default keeper)
EOF
}

GATEWAY_USER=""
DOOR_PORT=18922
while [ $# -gt 0 ]; do
  case "$1" in
    --gateway-user) [ $# -ge 2 ] || { usage >&2; exit 2; }; GATEWAY_USER="$2"; shift 2 ;;
    --door-port) [ $# -ge 2 ] && [[ "$2" =~ ^[0-9]+$ ]] || { usage >&2; exit 2; }; DOOR_PORT="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
export MC_GATEWAY_USER="$GATEWAY_USER" MC_DOOR_PORT="$DOOR_PORT"

exec python3 -I - <<'PY'
import errno
import json
import os
import pwd
import grp
import re
import shlex
import shutil
import socket
import stat
import subprocess

E = os.environ
OVERRIDES = [k for k in ("MACHINE_CHECK_ROOT", "MACHINE_CHECK_PROC", "MACHINE_CHECK_ID", "MACHINE_CHECK_PASSWD",
                         "MACHINE_CHECK_GROUP", "MACHINE_CHECK_SUDO", "MACHINE_CHECK_TAILSCALE",
                         "MACHINE_CHECK_GETFACL", "MACHINE_CHECK_PORT_START", "MACHINE_CHECK_KEEPER_SOCK",
                         "MACHINE_CHECK_PWCHECK_SOCK", "MACHINE_CHECK_VAULT_USER") if k in E]
TEST = bool(OVERRIDES)
ROOT = E.get("MACHINE_CHECK_ROOT", "").rstrip("/")
PROC = E.get("MACHINE_CHECK_PROC", "/proc")
VAULT_USER = E.get("MACHINE_CHECK_VAULT_USER", "keeper")
KEEPER_SOCK = E.get("MACHINE_CHECK_KEEPER_SOCK", ROOT + "/run/keeper/keeper.sock")
PWCHECK_SOCK = E.get("MACHINE_CHECK_PWCHECK_SOCK", ROOT + "/run/keeper-pwcheck.sock")
DOOR_PORT = int(E["MC_DOOR_PORT"])
GATEWAY_OPT = E.get("MC_GATEWAY_USER", "")
SEARCH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"]
UNIT_DIRS = ["/etc/systemd/system", "/run/systemd/system", "/usr/local/lib/systemd/system", "/usr/lib/systemd/system",
             "/lib/systemd/system"]
ROOT_EQUAL = ["docker", "lxd", "lxc", "incus-admin", "incus", "disk", "shadow", "kmem", "libvirt", "sudo", "wheel",
              "root"]


class Unknown(Exception):
    """The fact cannot be established: the check FAILs."""


def program(var, name):
    """The program to run, or None when it does not exist."""
    p = E.get(var)
    if p is not None:
        return p if os.path.isfile(p) and os.access(p, os.X_OK) else None
    for d in SEARCH:
        c = os.path.join(d, name)
        if os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return None


def run(argv, timeout=15):
    return subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)


def errname(e):
    n = getattr(e, "errno", None)
    return errno.errorcode.get(n, type(e).__name__) if n else type(e).__name__


def show(path):
    """A path as the machine knows it (without the test root prefix)."""
    if ROOT and (path == ROOT or path.startswith(ROOT + "/")):
        return path[len(ROOT):] or "/"
    return path


# ---------------------------------------------------------------- who I am, who others are
def ident():
    idp = program("MACHINE_CHECK_ID", "id")
    if not idp:
        raise Unknown("no id program")
    out = {}
    for flag in ("-u", "-un", "-G", "-Gn"):
        try:
            r = run([idp, flag])
        except Exception as e:
            raise Unknown("id %s: %s" % (flag, errname(e)))
        if r.returncode != 0 or not r.stdout.strip():
            raise Unknown("id %s failed" % flag)
        out[flag] = r.stdout.split()
    try:
        return {"uid": int(out["-u"][0]), "name": out["-un"][0], "gids": {int(g) for g in out["-G"]},
                "gnames": set(out["-Gn"])}
    except ValueError:
        raise Unknown("id printed something unexpected")


def read_db(path, fields):
    rows = []
    try:
        with open(path) as f:
            for ln in f:
                ln = ln.rstrip("\n")
                if not ln or ln.startswith("#"):
                    continue
                parts = ln.split(":")
                if len(parts) >= fields:
                    rows.append(parts)
    except OSError as e:
        raise Unknown("%s unreadable (%s)" % (path, errname(e)))
    return rows


def user_by_name(name):
    """(uid, primary gid) or None."""
    if "MACHINE_CHECK_PASSWD" in E:
        for p in read_db(E["MACHINE_CHECK_PASSWD"], 7):
            if p[0] == name:
                return int(p[2]), int(p[3])
        return None
    try:
        pw = pwd.getpwnam(name)
        return pw.pw_uid, pw.pw_gid
    except KeyError:
        return None


def user_by_uid(uid):
    if "MACHINE_CHECK_PASSWD" in E:
        for p in read_db(E["MACHINE_CHECK_PASSWD"], 7):
            if p[2] == str(uid):
                return p[0]
        return None
    try:
        return pwd.getpwuid(uid).pw_name
    except KeyError:
        return None


def account_groups(name):
    """{gid: group name} of the account in the group database (primary group included)."""
    u = user_by_name(name)
    if u is None:
        raise Unknown("account %s not in the account database" % name)
    out = {}
    if "MACHINE_CHECK_GROUP" in E:
        for p in read_db(E["MACHINE_CHECK_GROUP"], 4):
            if int(p[2]) == u[1] or name in [m.strip() for m in p[3].split(",")]:
                out[int(p[2])] = p[0]
        if u[1] not in out:
            out[u[1]] = str(u[1])
        return out
    for g in os.getgrouplist(name, u[1]):
        try:
            out[g] = grp.getgrgid(g).gr_name
        except KeyError:
            out[g] = str(g)
    return out


# ---------------------------------------------------------------- may I write it?
def mode_allows(st, uid, gids, bit):
    """bit: 4 read, 2 write, 1 search; POSIX classes: owner first, then group, then other."""
    if uid == 0:
        return True
    if st.st_uid == uid:
        return bool(st.st_mode & (bit << 6))
    if st.st_gid in gids:
        return bool(st.st_mode & (bit << 3))
    return bool(st.st_mode & bit)


class Me:
    def __init__(self, idt, groups):
        self.uid = idt["uid"]
        self.gids = set(idt["gids"]) | set(groups)
        # the real identity is in use only when id was not replaced: then the kernel's own answer (ACLs included)
        self.real = "MACHINE_CHECK_ID" not in E

    def writable(self, path, st):
        if stat.S_ISLNK(st.st_mode):
            return False  # a link's mode is always 777; replacing it needs write on its folder, walked next
        if mode_allows(st, self.uid, self.gids, 2):
            return True
        if self.real:
            try:
                return os.access(path, os.W_OK, follow_symlinks=False)
            except (OSError, NotImplementedError):
                return os.access(path, os.W_OK)
        return False


def chain_offenders(path, me):
    """Offending components of PATH (the leaf and every parent up to the root), as stored paths."""
    bad = []
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return bad
    if not stat.S_ISLNK(st.st_mode) and me.writable(path, st):
        bad.append(path)
    child, child_st = path, st
    top = ROOT or "/"
    while child != top and child not in ("/", ""):
        parent = os.path.dirname(child) or "/"
        if ROOT and not (parent == ROOT or parent.startswith(ROOT + "/")):
            break
        try:
            pst = os.lstat(parent)
        except OSError as e:
            raise Unknown("%s: %s" % (show(parent), errname(e)))
        if me.writable(parent, pst):
            sticky_safe = (pst.st_mode & stat.S_ISVTX) and pst.st_uid != me.uid and child_st.st_uid != me.uid
            if not sticky_safe:
                bad.append(parent)
        child, child_st = parent, pst
    return bad


def check_paths(paths, me):
    bad = []
    for p in paths:
        cands = [p]
        try:
            rp = os.path.realpath(p)
            if rp != p:
                cands.append(rp)
        except OSError:
            pass
        for c in cands:
            for b in chain_offenders(c, me):
                if b not in bad:
                    bad.append(b)
    return bad


# ---------------------------------------------------------------- what root runs
def resolve_bare(word):
    for d in SEARCH:
        c = ROOT + d + "/" + word
        if os.path.exists(c):
            return c
    return None


def words_to_paths(words, first_bare=True):
    """Absolute words that exist (under ROOT), and the first word resolved when it is a bare program name."""
    out = []
    for i, w in enumerate(words):
        if "%" in w or "$" in w:
            continue
        if w.startswith("/"):
            if os.path.exists(ROOT + w) or os.path.islink(ROOT + w):
                out.append(ROOT + w)
        elif i == 0 and first_bare and re.match(r"^[A-Za-z0-9_.+-]+$", w):
            c = resolve_bare(w)
            if c:
                out.append(c)
    return out


def unit_text(path):
    try:
        with open(path) as f:
            return f.read()
    except OSError as e:
        raise Unknown("%s unreadable (%s)" % (show(path), errname(e)))


def service_lines(text):
    """(key, value) of the [Service] section, continuation lines joined."""
    out, section, buf = [], None, ""
    for raw in text.splitlines():
        line = buf + raw
        if line.endswith("\\"):
            buf = line[:-1] + " "
            continue
        buf = ""
        s = line.strip()
        if not s or s[0] in "#;":
            continue
        if s.startswith("[") and s.endswith("]"):
            section = s[1:-1]
            continue
        if section == "Service" and "=" in s:
            k, v = s.split("=", 1)
            out.append((k.strip(), v.strip()))
    return out


def root_unit_paths():
    """(paths root executes from units, unit files, unit folders)"""
    units = {}
    folders = []
    for d in UNIT_DIRS:
        rd = ROOT + d
        if not os.path.isdir(rd):
            continue
        folders.append(rd)
        try:
            names = sorted(os.listdir(rd))
        except OSError as e:
            raise Unknown("cannot list %s (%s)" % (show(rd), errname(e)))
        for n in names:
            full = os.path.join(rd, n)
            if n.endswith(".d") and os.path.isdir(full):
                folders.append(full)
                try:
                    confs = sorted(c for c in os.listdir(full) if c.endswith(".conf"))
                except OSError as e:
                    raise Unknown("cannot list %s (%s)" % (show(full), errname(e)))
                units.setdefault(n[:-2], {"main": None, "drop": []})["drop"].extend(os.path.join(full, c)
                                                                                    for c in confs)
            elif n.endswith(".service"):
                u = units.setdefault(n, {"main": None, "drop": []})
                if u["main"] is None:  # the first folder in the search order wins
                    u["main"] = full
    paths, files = [], []
    for name, u in units.items():
        if u["main"] is None:
            continue
        try:
            if os.path.realpath(u["main"]) == "/dev/null":
                continue
        except OSError:
            pass
        files.append(u["main"])
        files.extend(u["drop"])
        lines = service_lines(unit_text(u["main"]))
        for dp in sorted(u["drop"], key=os.path.basename):
            lines.extend(service_lines(unit_text(dp)))
        user, dynamic, execs = "", False, []
        for k, v in lines:
            if k == "User":
                user = v
            elif k == "DynamicUser":
                dynamic = v.lower() in ("yes", "true", "1", "on")
            elif k.startswith("Exec") and v:
                execs.append(v)
        as_root = not dynamic and user in ("", "root", "0")
        for v in execs:
            m = re.match(r"^([-@:+!|]*)(.*)$", v)
            prefix, cmd = m.group(1), m.group(2)
            if not (as_root or "+" in prefix):
                continue
            try:
                words = shlex.split(cmd)
            except ValueError:
                words = cmd.split()
            if "@" in prefix and len(words) >= 2:
                words = [words[0]] + words[2:]
            paths.extend(words_to_paths(words))
    return paths, files, folders


def cron_command_paths(cmd):
    try:
        lx = shlex.shlex(cmd, posix=True, punctuation_chars=True)
        lx.whitespace_split = True
        toks = list(lx)
    except ValueError:
        toks = cmd.split()
    out, start = [], True
    for t in toks:
        if t and set(t) <= set("();<>|&"):
            start = True
            continue
        out.extend(words_to_paths([t], first_bare=start))
        start = False
    return out


def root_cron_paths():
    paths, files, folders = [], [], []
    crontab = ROOT + "/etc/crontab"
    tabs = []
    if os.path.lexists(crontab):
        tabs.append(crontab)
    crond = ROOT + "/etc/cron.d"
    if os.path.isdir(crond):
        folders.append(crond)
        try:
            tabs.extend(os.path.join(crond, n) for n in sorted(os.listdir(crond)) if not n.startswith("."))
        except OSError as e:
            raise Unknown("cannot list /etc/cron.d (%s)" % errname(e))
    for t in tabs:
        files.append(t)
        for ln in unit_text(t).splitlines():
            s = ln.strip()
            if not s or s.startswith("#") or re.match(r"^[A-Za-z_][A-Za-z0-9_]*\s*=", s):
                continue
            f = s.split()
            if f[0].startswith("@"):
                if len(f) < 3:
                    continue
                user, cmd = f[1], s.split(None, 2)[2]
            else:
                if len(f) < 7:
                    continue
                user, cmd = f[5], s.split(None, 6)[6]
            if user in ("root", "0"):
                paths.extend(cron_command_paths(cmd))
    for k in ("hourly", "daily", "weekly", "monthly"):
        d = ROOT + "/etc/cron." + k
        if os.path.isdir(d):
            folders.append(d)
            try:
                files.extend(os.path.join(d, n) for n in sorted(os.listdir(d)))
            except OSError as e:
                raise Unknown("cannot list /etc/cron.%s (%s)" % (k, errname(e)))
    for extra in ("/etc/anacrontab",):
        if os.path.lexists(ROOT + extra):
            files.append(ROOT + extra)
    for extra in ("/var/spool/cron", "/var/spool/cron/crontabs"):
        if os.path.isdir(ROOT + extra):
            folders.append(ROOT + extra)
    return paths, files, folders


# ---------------------------------------------------------------- /proc
def proc_pids():
    try:
        return sorted(int(n) for n in os.listdir(PROC) if n.isdigit())
    except OSError as e:
        raise Unknown("cannot list %s (%s)" % (PROC, errname(e)))


def proc_status(pid):
    """{"uid": real uid, "groups": [gid]} or None when the process is gone or hidden."""
    try:
        with open("%s/%d/status" % (PROC, pid)) as f:
            text = f.read()
    except OSError:
        return None
    out = {}
    for ln in text.splitlines():
        if ln.startswith("Uid:"):
            out["uid"] = int(ln.split()[1])
        elif ln.startswith("Gid:"):
            out["gid"] = int(ln.split()[1])
        elif ln.startswith("Groups:"):
            out["groups"] = [int(g) for g in ln.split()[1:]]
    return out if "uid" in out else None


def proc_argv(pid):
    try:
        with open("%s/%d/cmdline" % (PROC, pid), "rb") as f:
            raw = f.read()
    except OSError:
        return None
    return [a.decode("utf-8", "replace") for a in raw.split(b"\0") if a]


def is_gateway(argv):
    if not argv:
        return False
    if os.path.basename(argv[0]).startswith("openclaw-gateway"):
        return True
    if "gateway" not in argv[1:]:
        return False
    if any("machine-check" in a for a in argv):
        return False
    head = argv[:argv.index("gateway")]
    return any(re.search(r"(openclaw|tinkerclaw)", os.path.basename(a) + " " + a) for a in head)


def gateway_processes():
    """[(pid, status)] of the running gateway."""
    out = []
    for pid in proc_pids():
        argv = proc_argv(pid)
        if argv and is_gateway(argv):
            st = proc_status(pid)
            if st:
                out.append((pid, st))
    return out


# ---------------------------------------------------------------- socket and ACL
def connect_refused(path):
    """(passes, reason)"""
    if not os.path.lexists(path):
        return False, "%s missing" % show(path)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        s.connect(path)
    except PermissionError:
        return True, "%s refuses this user (EACCES)" % show(path)
    except ConnectionRefusedError:
        return False, "%s lets this user in but nothing listens (ECONNREFUSED): it would accept this user" % show(path)
    except OSError as e:
        return False, "%s: cannot establish (%s)" % (show(path), errname(e))
    finally:
        s.close()
    return False, "%s accepted a connection from this user" % show(path)


def acl_entries(path):
    """[(tag, qualifier, perms)] from getfacl, or None when there is no getfacl program."""
    gf = program("MACHINE_CHECK_GETFACL", "getfacl")
    if not gf:
        return None
    try:
        r = run([gf, "-n", "-p", path])
    except Exception as e:
        raise Unknown("getfacl %s: %s" % (show(path), errname(e)))
    if r.returncode != 0:
        raise Unknown("getfacl %s failed" % show(path))
    out = []
    for ln in r.stdout.splitlines():
        ln = ln.split("#", 1)[0].strip()
        if not ln:
            continue
        p = ln.split(":")
        if len(p) < 3:
            continue
        out.append((p[0], p[1], p[2]))
    if not any(t == "user" and q == "" for t, q, _ in out):
        raise Unknown("getfacl %s printed no base entries" % show(path))
    return out


def may(path, uid, gids, bit):
    """Can the user (uid, gids) use PATH with BIT (2 write, 1 search) by mode and ACL? (allowed, how)"""
    st = os.stat(path)
    acl = acl_entries(path)
    letter = {4: "r", 2: "w", 1: "x"}[bit]
    if acl is None:
        return mode_allows(st, uid, gids, bit), "mode bits (no getfacl)"
    if uid == 0:
        return True, "root"
    mask = next((p for t, q, p in acl if t == "mask"), None)

    def masked(p):
        return letter in p and (mask is None or letter in mask)
    if st.st_uid == uid:
        return any(t == "user" and q == "" and letter in p for t, q, p in acl), "owner"
    named = [p for t, q, p in acl if t == "user" and q == str(uid)]
    if named:
        return masked(named[0]), "named ACL entry"
    groups = [p for t, q, p in acl if (t == "group" and q == "" and st.st_gid in gids)
              or (t == "group" and q.isdigit() and int(q) in gids)]
    if groups:
        return any(masked(p) for p in groups), "group"
    return any(t == "other" and letter in p for t, q, p in acl), "other"


# ---------------------------------------------------------------- the checks
results = []


def report(cid, ok, reason):
    results.append((cid, ok))
    print("%s %s %s" % ("PASS" if ok else "FAIL", cid, reason), flush=True)


_ident, _me = {}, {}


def me_ident():
    if "v" not in _ident:
        try:
            _ident["v"] = ident()
        except Unknown as e:
            _ident["v"] = e
    if isinstance(_ident["v"], Unknown):
        raise _ident["v"]
    return _ident["v"]


def me():
    if "v" not in _me:
        idt = me_ident()
        _me["v"] = Me(idt, account_groups(idt["name"]))
    return _me["v"]


def check1():
    idt = me_ident()
    if idt["uid"] == 0:
        return False, "running as root"
    acct = set(account_groups(idt["name"]).values())
    hit = sorted((idt["gnames"] | acct) & {"sudo", "wheel", "admin"})
    if hit:
        return False, "member of %s" % ",".join(hit)
    note = "(a sudo rule that needs a password is not visible from here; root can confirm with: sudo -l -U %s)" \
           % idt["name"]
    sp = program("MACHINE_CHECK_SUDO", "sudo")
    if not sp:
        return True, "no sudo/wheel/admin group, no sudo program " + note
    try:
        r = run([sp, "-n", "-l"])
    except Exception as e:
        return False, "sudo -n -l: cannot establish (%s)" % errname(e)
    text = (r.stdout + r.stderr).lower()
    if r.returncode == 0:
        return False, "sudo -n -l lists rules for this user"
    if "may not run sudo" in text:
        return True, "no sudo/wheel/admin group, sudo -n -l: may not run sudo " + note
    if "password is required" in text:
        return True, "no sudo/wheel/admin group, sudo -n -l asks for a password " + note
    return False, "sudo -n -l failed in an unknown way: cannot establish"


def check2():
    idt = me_ident()
    acct = set(account_groups(idt["name"]).values())
    hit_proc = sorted(idt["gnames"] & set(ROOT_EQUAL))
    hit_db = sorted(acct & set(ROOT_EQUAL))
    if hit_proc or hit_db:
        return False, "root-equal group: %s" % ",".join(sorted(set(hit_proc) | set(hit_db)))
    m = me()
    socks = []
    for p in ("/run/docker.sock", "/var/run/docker.sock", "/run/containerd/containerd.sock",
              "/var/run/containerd/containerd.sock"):
        rp = ROOT + p
        try:
            st = os.stat(rp)
        except FileNotFoundError:
            continue
        except OSError as e:
            return False, "%s: cannot establish (%s)" % (p, errname(e))
        if m.writable(rp, st):
            socks.append(p)
    if socks:
        return False, "writable: %s" % ",".join(socks)
    return True, "no root-equal group (process or account), no writable docker/containerd socket"


def check3():
    m = me()
    up, ufiles, ufolders = root_unit_paths()
    cp, cfiles, cfolders = root_cron_paths()
    if not ufolders:
        raise Unknown("no unit folder found")
    allp = []
    for p in up + ufiles + ufolders + cp + cfiles + cfolders:
        if p not in allp:
            allp.append(p)
    bad = check_paths(allp, m)
    note = "(root's own crontab is not readable from here)"
    if bad:
        return False, "%d writable path(s): %s %s" % (len(bad), " ".join(show(b) for b in bad[:5]), note)
    return True, "%d paths root runs or reads checked, none writable %s" % (len(allp), note)


def check4():
    # /etc/keeper holds root's settings, readable by design (keeperd.json, catalogue.json, recipients.txt);
    # the one file there that must stay closed is the client token file
    known = {"/var/lib/keeper": ["vault", "vault.age", "state.json"],
             "/var/lib/keeper-pwcheck": ["state.json"]}
    bad = []
    tokens = "/etc/keeper/client-tokens"
    try:
        os.close(os.open(ROOT + tokens, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0)))
        bad.append("%s opens" % tokens)
    except PermissionError:
        pass
    except OSError as e:
        bad.append("%s: cannot establish (%s)" % (tokens, errname(e)))
    for d, names in known.items():
        rd = ROOT + d
        if not os.path.lexists(rd):
            bad.append("%s missing" % d)
            continue
        listed = None
        try:
            listed = os.listdir(rd)
            bad.append("%s can be listed" % d)
        except PermissionError:
            pass
        except OSError as e:
            bad.append("%s: cannot establish (%s)" % (d, errname(e)))
            continue
        tries = [os.path.join(rd, n) for n in names]
        if listed is not None:
            for top, dirs, files in os.walk(rd):
                tries.extend(os.path.join(top, f) for f in files)
                if len(tries) > 500:
                    break
        for t in tries:
            try:
                fd = os.open(t, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0))
            except OSError:
                continue
            os.close(fd)
            bad.append("%s opens" % show(t))
            break
    if bad:
        return False, "; ".join(bad)
    return True, "client-tokens closed; /var/lib/keeper, /var/lib/keeper-pwcheck: cannot list, no known file opens"


def check5():
    vu = user_by_name(VAULT_USER)
    if vu is None:
        return False, "vault user %s not in the account database" % VAULT_USER
    pids = [p for p in proc_pids() if (proc_status(p) or {}).get("uid") == vu[0]]
    if not pids:
        return False, "no process of %s visible: cannot establish" % VAULT_USER
    bad = []
    for pid in pids:
        try:
            os.kill(pid, 0)
            bad.append("kill -0 %d accepted" % pid)
        except PermissionError:
            pass
        except ProcessLookupError:
            bad.append("pid %d gone during the check" % pid)
            continue
        for leaf in ("environ", "mem"):
            try:
                fd = os.open("%s/%d/%s" % (PROC, pid, leaf), os.O_RDONLY)
            except OSError:
                continue
            os.close(fd)
            bad.append("/proc/%d/%s opens" % (pid, leaf))
    if bad:
        return False, "; ".join(bad[:5])
    return True, "%d process(es) of %s: kill -0 refused, environ and mem do not open" % (len(pids), VAULT_USER)


def gateway_identity():
    """(uid, name, gids, how)"""
    procs = gateway_processes()
    if GATEWAY_OPT:
        u = user_by_name(GATEWAY_OPT)
        if u is None:
            raise Unknown("gateway user %s not in the account database" % GATEWAY_OPT)
        mine = [st for _, st in procs if st["uid"] == u[0] and "groups" in st]
        if mine:
            g = set(mine[0]["groups"]) | {mine[0].get("gid", u[1])}
            return u[0], GATEWAY_OPT, g, "--gateway-user, groups of its running process"
        return u[0], GATEWAY_OPT, set(account_groups(GATEWAY_OPT)), "--gateway-user, account groups"
    uids = sorted({st["uid"] for _, st in procs})
    if not uids:
        raise Unknown("gateway process not found in %s (give --gateway-user)" % PROC)
    if len(uids) > 1:
        raise Unknown("gateway processes run as more than one user (%s)" % ",".join(map(str, uids)))
    uid = uids[0]
    name = user_by_uid(uid) or str(uid)
    st = procs[0][1]
    if "groups" in st:
        return uid, name, set(st["groups"]) | ({st["gid"]} if "gid" in st else set()), "running process"
    try:
        return uid, name, set(account_groups(name)), "running process, account groups"
    except Unknown:
        return uid, name, set(), "running process, no groups known"


def check7():
    uid, name, gids, how = gateway_identity()
    if not os.path.lexists(KEEPER_SOCK):
        return False, "%s missing" % show(KEEPER_SOCK)
    ok, why = may(KEEPER_SOCK, uid, gids, 2)
    if not ok:
        return False, "gateway user %s cannot write %s (%s)" % (name, show(KEEPER_SOCK), why)
    d = os.path.dirname(KEEPER_SOCK)
    top = ROOT or "/"
    while True:
        dok, dwhy = may(d, uid, gids, 1)
        if not dok:
            return False, "gateway user %s cannot enter %s (%s)" % (name, show(d), dwhy)
        if d == top or d == "/" or (ROOT and not d.startswith(ROOT + "/")):
            break
        d = os.path.dirname(d)
    return True, "gateway user %s can connect to %s (%s; %s)" % (name, show(KEEPER_SOCK), why, how)


def check8():
    idt = me_ident()
    uid, name, _, how = gateway_identity()
    if uid == idt["uid"]:
        return False, "the gateway runs as this user (%s)" % name
    return True, "gateway user %s (uid %d, from %s) is not this user (uid %d)" % (name, uid, how, idt["uid"])


def check9():
    idt = me_ident()
    ts = program("MACHINE_CHECK_TAILSCALE", "tailscale")
    if not ts:
        return True, "no tailscale program on this machine"
    try:
        r = run([ts, "debug", "prefs"])
    except Exception as e:
        return False, "tailscale debug prefs: cannot establish (%s)" % errname(e)
    if r.returncode != 0:
        return False, "tailscale debug prefs failed (exit %d): cannot establish" % r.returncode
    try:
        prefs = json.loads(r.stdout)
        op = prefs.get("OperatorUser", "")
    except (ValueError, AttributeError):
        return False, "tailscale debug prefs printed no JSON: cannot establish"
    if not isinstance(op, str):
        return False, "OperatorUser is not text: cannot establish"
    if op and (op == idt["name"] or op == str(idt["uid"])):
        return False, "this user is the Tailscale operator (can repoint the served keeper page)"
    return True, "Tailscale operator is %s, not this user" % (op or "unset")


def socket_unit_on_port(port):
    found = []
    for d in UNIT_DIRS:
        rd = ROOT + d
        if not os.path.isdir(rd):
            continue
        try:
            names = os.listdir(rd)
        except OSError as e:
            raise Unknown("cannot list %s (%s)" % (d, errname(e)))
        for n in names:
            if not n.endswith(".socket"):
                continue
            try:
                text = unit_text(os.path.join(rd, n))
            except Unknown:
                continue
            for ln in text.splitlines():
                m = re.match(r"^\s*ListenStream\s*=\s*(\S+)\s*$", ln)
                if m and re.search(r"(^|:)%d$" % port, m.group(1)):
                    found.append(n)
    enabled = set()
    wants_root = ROOT + "/etc/systemd/system"
    if os.path.isdir(wants_root):
        for w in os.listdir(wants_root):
            wd = os.path.join(wants_root, w)
            if (w.endswith(".wants") or w.endswith(".requires")) and os.path.isdir(wd):
                enabled.update(os.listdir(wd))
    return sorted(set(n for n in found if n in enabled))


def check10():
    if "MACHINE_CHECK_PORT_START" in E:
        raw = E["MACHINE_CHECK_PORT_START"]
    else:
        try:
            with open(PROC + "/sys/net/ipv4/ip_unprivileged_port_start") as f:
                raw = f.read()
        except OSError:
            raw = None
    start = None
    if raw is not None:
        try:
            start = int(raw.strip())
        except ValueError:
            start = None
    if start is not None and DOOR_PORT < start:
        return True, "port %d is below ip_unprivileged_port_start %d" % (DOOR_PORT, start)
    units = socket_unit_on_port(DOOR_PORT)
    if units:
        return True, "port %d is held by enabled socket unit %s" % (DOOR_PORT, ",".join(units))
    if start is None:
        return False, "ip_unprivileged_port_start unknown and no enabled socket unit on %d: cannot establish" % \
            DOOR_PORT
    return False, "port %d >= ip_unprivileged_port_start %d and no enabled socket unit holds it" % (DOOR_PORT, start)


CHECKS = [
    ("1", check1), ("2", check2), ("3", check3), ("4", check4), ("5", check5),
    ("6", lambda: connect_refused(KEEPER_SOCK)), ("7", check7), ("8", check8), ("9", check9), ("10", check10),
    ("11", lambda: connect_refused(PWCHECK_SOCK)),
]

if TEST:
    print("TEST MODE: overrides active (%s); this run does not describe the real machine" % ", ".join(OVERRIDES),
          flush=True)
for cid, fn in CHECKS:
    try:
        ok, reason = fn()
    except Unknown as e:
        ok, reason = False, "cannot establish: %s" % e
    except subprocess.TimeoutExpired:
        ok, reason = False, "cannot establish: a program timed out"
    except Exception as e:  # never a traceback, never a PASS
        ok, reason = False, "cannot establish: %s" % errname(e)
    report(cid, ok, reason)

failed = [c for c, ok in results if not ok]
prefix = "TEST MODE " if TEST else ""
if failed:
    print("%sSUMMARY FAIL: %d of %d checks failed (%s); this machine does not lock this user out" %
          (prefix, len(failed), len(results), " ".join(failed)))
    raise SystemExit(1)
print("%sSUMMARY PASS: all %d checks passed" % (prefix, len(results)))
raise SystemExit(0)
PY
