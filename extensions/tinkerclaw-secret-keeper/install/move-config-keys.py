#!/usr/bin/env python3
"""Unit 1.1 kit: move every secret-shaped value out of openclaw.json into ~/.openclaw/.env, leaving an env reference.

FOR: no key in plain text in a file that git backs up every night. ~/.openclaw/.env is git-ignored and is loaded by the
     gateway at start (src/infra/dotenv.ts: the global ~/.openclaw/.env is the trusted operator surface; a variable
     already in the process environment wins over it).
DERIVED: 2026-11-28, turn 05. Reference syntax: `${NAME}` inside a string, substituted at config load for any string value
     (src/config/env-substitution.ts: NAME must match [A-Z_][A-Z0-9_]*; `$${` escapes; a missing variable stops the load
     with MissingEnvVarError). A config write keeps the reference (src/config/env-preserve.ts). This is the shape
     models.providers.deepinfra.apiKey already has. Which paths are secret: the gateway's own list
     (src/config/sensitive-paths.ts, SENSITIVE_PATTERNS minus its whitelist), plus any D2 detector span anywhere.
CHANGE: names are stable: a key of the `env` block keeps its own name; any other path becomes CFG_<PATH> (upper case,
     every other character `_`). A name already in .env with a different value gets a _2, _3 suffix.

Usage
  move-config-keys.py --dry-run [--config FILE] [--env FILE]       names and paths only; changes nothing
  move-config-keys.py --apply   [--config FILE] [--env FILE] [--validate-cmd "openclaw config validate"]
  move-config-keys.py --readers DIR [DIR ...]                       files that read openclaw.json directly (they would
                                                                    see the `${NAME}` text, not the value)
--apply: (1) backup FILE.bak-keeper-<UTC stamp> beside it, mode 0600; (2) append NAME='value' lines to .env (0600, temp
file + rename); (3) write the config (temp file + rename, mode kept); (4) run the validate command with
OPENCLAW_CONFIG_PATH=FILE, and `openclaw secrets audit` before and after: its unresolved=N must not grow (measured
2026-11-28: `config validate` passes with a missing variable, the audit does not: exit 2, REF_UNRESOLVED). On a
failure the config AND .env are put back from their backups and the exit is 4.
No value is ever printed, logged or put in an argument: values move from one file to the other inside this process.
"""
import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "scrubber"))
import detect  # noqa: E402

SENSITIVE = [re.compile(p, re.I) for p in (r"token$", r"password", r"secret", r"api.?key", r"encrypt.?key", r"private.?key",
                                            r"serviceaccount(?:ref)?$", r"session_key$")]
WHITELIST = ("maxtokens", "maxoutputtokens", "maxinputtokens", "maxcompletiontokens", "contexttokens", "totaltokens",
             "tokencount", "tokenlimit", "tokenbudget", "passwordfile")
TEMPLATE = re.compile(r"\$\{[A-Z_][A-Z0-9_]*\}")
NAME_OK = re.compile(r"^[A-Z_][A-Z0-9_]*$")
RAW_OK = re.compile(r"^[A-Za-z0-9._~+/=:@%-]+$")


def sensitive_path(path):
    low = path.lower()
    if any(low.endswith(w) for w in WHITELIST):
        return False
    return any(p.search(path) for p in SENSITIVE)


def leaves(obj, path=()):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from leaves(v, path + (k,))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from leaves(v, path + (i,))
    elif isinstance(obj, str):
        yield path, obj


def dotted(path):
    return ".".join("[%d]" % p if isinstance(p, int) else str(p) for p in path).replace(".[", "[")


def env_name(path):
    if len(path) >= 2 and path[0] == "env" and isinstance(path[-1], str) and NAME_OK.match(path[-1]):
        return path[-1]  # env.X and env.vars.X: the variable keeps its own name
    return "CFG_" + re.sub(r"[^A-Z0-9]+", "_", dotted(path).upper()).strip("_")


def read_env(path):
    out = {}
    if not os.path.exists(path):
        return out
    with open(path, encoding="utf-8") as f:
        for line in f:
            m = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$", line.rstrip("\n"))
            if not m:
                continue
            v = m.group(2).strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                v = v[1:-1]
            out[m.group(1)] = v
    return out


def env_line(name, value):
    if RAW_OK.match(value):
        return "%s=%s\n" % (name, value)
    if "'" not in value and "\n" not in value:
        return "%s='%s'\n" % (name, value)  # dotenv: single quotes are taken raw
    raise ValueError("a value at a moved path cannot be written to .env safely (quote or newline)")


def plan(cfg, existing_env, det, skip=()):
    """-> list of moves {path, name, reason, start, end} (no value). skip: dotted paths left where they are."""
    moves, taken = [], dict(existing_env)
    for path, value in leaves(cfg):
        if not value or TEMPLATE.search(value):
            continue  # empty, or already a reference
        if dotted(path) in skip:
            continue
        spans = [s for s in detect.detect(value, det) if s["rule"].startswith("d2-")]
        if sensitive_path(dotted(path)) and len(value) >= 8:
            start, end, reason = 0, len(value), "sensitive-path"
        elif spans:
            start, end, reason = spans[0]["start"], spans[0]["end"], spans[0]["rule"]
        else:
            continue
        secret = value[start:end]
        base = env_name(path)
        name, n = base, 1
        while name in taken and taken[name] != secret:
            n += 1
            name = "%s_%d" % (base, n)
        taken[name] = secret
        if "$" in value[:start] + value[end:]:
            raise ValueError("the text around a value at %s holds '$': move it by hand" % dotted(path))
        moves.append({"path": path, "name": name, "reason": reason, "start": start, "end": end, "reuse": existing_env.get(name) == secret})
    return moves


def set_at(obj, path, value):
    for p in path[:-1]:
        obj = obj[p]
    obj[path[-1]] = value


def get_at(obj, path):
    for p in path:
        obj = obj[p]
    return obj


def write_atomic(path, data, mode):
    tmp = path + ".keeper-tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def readers(dirs):
    pat = re.compile(r"openclaw\.json")
    out = []
    for d in dirs:
        for root, dirnames, files in os.walk(os.path.expanduser(d)):
            dirnames[:] = [x for x in dirnames if x not in ("node_modules", ".git", "__pycache__", "dist", "agents", "sessions")]
            for name in files:
                if not name.endswith((".py", ".sh", ".mjs", ".js", ".ts", ".bash")) or name.endswith((".test.ts", ".d.ts")):
                    continue
                p = os.path.join(root, name)
                try:
                    with open(p, encoding="utf-8", errors="replace") as f:
                        text = f.read(2_000_000)
                except OSError:
                    continue
                if pat.search(text) and re.search(r"apiKey|token|secret|password|\.env\b", text, re.I):
                    out.append(p)
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="Move secret values from openclaw.json to ~/.openclaw/.env as ${NAME} references.")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--dry-run", action="store_true")
    g.add_argument("--apply", action="store_true")
    g.add_argument("--readers", nargs="+", metavar="DIR")
    ap.add_argument("--config", default=os.path.expanduser("~/.openclaw/openclaw.json"))
    ap.add_argument("--env", default=None, help="default: .env beside the config")
    ap.add_argument("--skip", action="append", default=[], metavar="PATH",
                    help="a dotted path to leave in place (repeatable), e.g. gateway.auth.token while scripts read it raw")
    ap.add_argument("--validate-cmd", default="openclaw config validate")
    ap.add_argument("--audit-cmd", default="openclaw secrets audit",
                    help="must print 'unresolved=N'; N after the move must not be higher than before ('' skips)")
    a = ap.parse_args(argv)
    if a.readers:
        for p in readers(a.readers):
            print(p.replace(os.path.expanduser("~"), "~", 1))
        return 0
    env_path = a.env or os.path.join(os.path.dirname(os.path.abspath(a.config)), ".env")
    with open(a.config, encoding="utf-8") as f:
        raw = f.read()
    cfg = json.loads(raw)
    existing = read_env(env_path)
    try:
        moves = plan(cfg, existing, detect.load_detectors(), skip=set(a.skip))
    except ValueError as e:
        sys.stderr.write("STOPPED: %s\n" % e)
        return 3
    for m in moves:
        print("%-60s -> %-50s %s%s" % (dotted(m["path"]), "${%s}" % m["name"], m["reason"], " (already in .env)" if m["reuse"] else ""))
    print("moves: %d%s" % (len(moves), " (skipped: %d path(s) by --skip)" % len(a.skip) if a.skip else ""))
    if a.dry_run or not moves:
        return 0
    env = dict(os.environ, OPENCLAW_CONFIG_PATH=os.path.abspath(a.config), OPENCLAW_STATE_DIR=os.path.dirname(os.path.abspath(a.config)))
    before = unresolved(a.audit_cmd, env)
    if a.audit_cmd and before is None:
        sys.stderr.write("STOPPED: the audit command did not print unresolved=N before the move\n")
        return 3
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    backup = "%s.bak-keeper-%s" % (a.config, stamp)
    fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(raw)
    env_backup = None
    old_env = ""
    if os.path.exists(env_path):
        with open(env_path, encoding="utf-8") as f:
            old_env = f.read()
        env_backup = "%s.bak-keeper-%s" % (env_path, stamp)
        fd = os.open(env_backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(old_env)
    add = ""
    for m in moves:
        value = get_at(cfg, m["path"])
        if not m["reuse"] and m["name"] not in read_env_text(add):
            add += env_line(m["name"], value[m["start"]:m["end"]])
        set_at(cfg, m["path"], value[: m["start"]] + "${%s}" % m["name"] + value[m["end"]:])
    new_env = old_env + ("" if not old_env or old_env.endswith("\n") else "\n")
    if add:
        new_env += "# moved from openclaw.json by move-config-keys.py %s\n" % stamp + add
    indent = 2 if raw.startswith("{\n  \"") else (4 if raw.startswith("{\n    \"") else 2)
    write_atomic(env_path, new_env, 0o600)
    write_atomic(a.config, json.dumps(cfg, indent=indent, ensure_ascii=False) + "\n", os.stat(a.config).st_mode & 0o777)
    print("backup: %s" % backup.replace(os.path.expanduser("~"), "~", 1))
    r = subprocess.run(shlex.split(a.validate_cmd), env=env, capture_output=True, text=True)
    after = unresolved(a.audit_cmd, env)
    audit_bad = bool(a.audit_cmd) and (after is None or after > before)
    if r.returncode != 0 or audit_bad:
        shutil.copyfile(backup, a.config)
        if env_backup:
            write_atomic(env_path, old_env, 0o600)
        else:
            os.remove(env_path)
        sys.stderr.write("VALIDATE FAILED (validate exit %d, unresolved before %s after %s): config and .env put back from the backups\n"
                         % (r.returncode, before, after))
        return 4
    print("validate: ok; unresolved references before %s, after %s" % (before, after))
    return 0


def unresolved(cmd, env):
    """The audit's unresolved-reference count (the gateway's own resolver), or None. The audit prints paths, no value."""
    if not cmd:
        return 0
    r = subprocess.run(shlex.split(cmd), env=env, capture_output=True, text=True)
    m = re.search(r"unresolved=(\d+)", r.stdout + r.stderr)
    return int(m.group(1)) if m else None


def read_env_text(text):
    names = set()
    for line in text.splitlines():
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=", line)
        if m:
            names.add(m.group(1))
    return names


if __name__ == "__main__":
    sys.exit(main())
