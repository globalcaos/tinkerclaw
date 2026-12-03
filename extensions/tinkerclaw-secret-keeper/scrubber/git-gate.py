#!/usr/bin/env python3
"""Secret Keeper git gate for pre-commit and pre-push (plan unit 1.2, section 4.7 last bullet). NOT installed.

FOR: keeping a secret out of the files that git sends to a remote in plain text, file by file.
DERIVED: 2026-11-27, turn 02. Detectors: rules/detectors.json through detect.py. Output: only what safeout.py allows
     (a path, a rule id, a line number, a count, a 12-hex id of a commit, a ticket id, a date).
CHANGE: the policy lives in decide(); the allowlist format in load_allowlist(). Install means putting two lines in a
     hook file (see --help): that is the owner's step, not this program's.

Usage
  git-gate.py pre-commit [--repo DIR] [--allowlist FILE] [--strict] [--report-only] [--fake-marker TEXT] [--max-bytes N]
  git-gate.py pre-push REMOTE URL [same options]        (git passes the pushed refs on stdin)

What it does
  pre-commit  reads each STAGED file as it would be committed (the index, not the working tree). A file with a blocking
              finding is unstaged with a message; the other files go on. If nothing is left, the commit is refused.
  pre-push    scans every file added or changed by the commits being pushed. A pushed commit cannot lose one file, so a
              blocking finding refuses the push and lists the commit and the file.
  Findings:   D2 (provider formats) block. D3 (context: looks like a password) are reported as suspects and do not
              block, unless --strict. A value that contains the fake marker (default FAKE; --fake-marker '' turns the
              exception off) is skipped: the test corpus must be committable.
  Allowlist:  JSON {"entries":[{"path": glob, "rule": id (optional), "ticket": id, "expires": "YYYY-MM-DD"}]}; default
              .git-gate-allowlist.json in the repository root. An entry needs a ticket and a date; an expired entry
              allows nothing and is reported. A malformed file stops the gate with exit 2 (a broken list never allows).
  Exit:       0 go on, 1 refuse, 2 error. Binary files and files over --max-bytes (default 20 MB) are not scanned and
              are counted in the summary.
Install (owner's step): in .git/hooks/pre-commit put  exec python3 -I /path/to/git-gate.py pre-commit  and in
.git/hooks/pre-push put  exec python3 -I /path/to/git-gate.py pre-push "$@"  (both executable).
"""
import argparse
import datetime
import fnmatch
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import detect  # noqa: E402
import safeout  # noqa: E402

ZERO = "0" * 40
TICKET_RE = re.compile(r"^[A-Za-z0-9._-]{1,40}$")
DATE_RE = re.compile(r"^\d{4}-\d\d-\d\d$")
MAX_LISTED = 200


class GateError(Exception):
    pass


def git(repo, *args, stdin=None, check=True):
    p = subprocess.run(["git", "-C", repo, *args], input=stdin, capture_output=True)
    if check and p.returncode != 0:
        raise GateError("git " + args[0] + " failed")
    return p


def load_allowlist(path, today):
    if not os.path.exists(path):
        return [], []
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        entries = data["entries"]
        if not isinstance(entries, list):
            raise ValueError
    except (ValueError, KeyError, OSError, TypeError):
        raise GateError("the allowlist is not valid JSON of the expected shape")
    live, expired = [], []
    for e in entries:
        if not isinstance(e, dict) or not isinstance(e.get("path"), str) or not e["path"]:
            raise GateError("an allowlist entry has no path")
        if not TICKET_RE.match(str(e.get("ticket", ""))) or not DATE_RE.match(str(e.get("expires", ""))):
            raise GateError("an allowlist entry needs a ticket and an expires date YYYY-MM-DD")
        if e.get("rule") is not None and not safeout.RULE_RE.match(str(e["rule"])):
            raise GateError("an allowlist entry names a rule that is not a rule id")
        (live if str(e["expires"]) >= today else expired).append(e)
    return live, expired


def scan_blob(det, data, fake_marker, max_bytes):
    """-> (status, findings). status: ok, binary, large. findings: (rule, line, exempt_fake)."""
    if len(data) > max_bytes:
        return "large", []
    if b"\x00" in data[:8192]:
        return "binary", []
    text = data.decode("utf-8", "replace")
    out = []
    for span in detect.detect(text, det):
        value = text[span["start"]:span["end"]]
        out.append((span["rule"], text.count("\n", 0, span["start"]) + 1, bool(fake_marker) and fake_marker in value))
    return "ok", out


def decide(path, findings, allow, expired, strict):
    """-> (blocking, suspects, allowed, expired_hits, exempt) as lists of (rule, line)."""
    blocking, suspects, allowed, expired_hits, exempt = [], [], [], [], []
    for rule, line, fake in findings:
        if fake:
            exempt.append((rule, line))
            continue
        entry = next((e for e in allow if fnmatch.fnmatch(path, e["path"]) and e.get("rule") in (None, rule)), None)
        if entry:
            allowed.append((rule, line, entry["ticket"]))
            continue
        if any(fnmatch.fnmatch(path, e["path"]) and e.get("rule") in (None, rule) for e in expired):
            expired_hits.append((rule, line))  # reported; it allows nothing
        if rule.startswith("d3-") and not strict:
            suspects.append((rule, line))
        else:
            blocking.append((rule, line))
    return blocking, suspects, allowed, expired_hits, exempt


def say(err, label, **fields):
    err.write(label + " " + safeout.render_pairs(**fields) + "\n")


def report_file(err, path, blocking, suspects, allowed, expired_hits, commit=None):
    for rule, line in blocking:
        fields = {"path": path, "rule": rule, "line": line}
        if commit:
            fields = {"digest": commit, **fields}
        say(err, "git-gate: BLOCKED", **fields)
    for rule, line in suspects:
        say(err, "git-gate: suspect", path=path, rule=rule, line=line)
    for rule, line, ticket in allowed:
        say(err, "git-gate: allowed", path=path, rule=rule, line=line, ticket=ticket)
    for rule, line in expired_hits:
        say(err, "git-gate: allowlist-expired", path=path, rule=rule, line=line)


def pre_commit(a, det, allow, expired, err):
    names = git(a.repo, "diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR").stdout.split(b"\0")
    paths = [n.decode("utf-8", "surrogateescape") for n in names if n]
    blocked, kept, skipped_binary, skipped_large = [], 0, 0, 0
    for path in paths:
        data = git(a.repo, "show", ":" + path, check=False).stdout
        status, findings = scan_blob(det, data, a.fake_marker, a.max_bytes)
        skipped_binary += status == "binary"
        skipped_large += status == "large"
        blocking, suspects, allowed, expired_hits, _ = decide(path, findings, allow, expired, a.strict)
        report_file(err, path, blocking, suspects, allowed, expired_hits)
        if blocking and not a.report_only:
            blocked.append(path)
        else:
            kept += 1
    for path in blocked:
        r = git(a.repo, "restore", "--staged", "--", path, check=False)
        if r.returncode != 0:  # an unborn branch has no HEAD to restore from
            git(a.repo, "rm", "--cached", "-q", "--", path, check=False)
    say(err, "git-gate: summary", staged=len(paths), unstaged=len(blocked), kept=kept)
    if skipped_binary or skipped_large:
        say(err, "git-gate: not-scanned", count=skipped_binary + skipped_large)
    if blocked and kept == 0:
        err.write("git-gate: nothing left to commit\n")
        return 1
    return 0


def pre_push(a, det, allow, expired, err, stdin):
    remote = a.remote or ""
    refused = 0
    listed = 0
    seen = set()
    for raw in stdin.read().splitlines():
        parts = raw.split()
        if len(parts) < 4:
            continue
        local_sha, remote_sha = parts[1], parts[3]
        if local_sha == ZERO:
            continue
        if remote_sha != ZERO:
            rev = ["rev-list", "%s..%s" % (remote_sha, local_sha)]
        else:
            rev = ["rev-list", local_sha, "--not", "--remotes=" + remote] if remote else ["rev-list", local_sha]
        commits = git(a.repo, *rev, check=False).stdout.decode().split()
        for c in commits:
            names = git(a.repo, "diff-tree", "-r", "--root", "--no-commit-id", "--name-only", "--diff-filter=ACMR", "-z", c).stdout.split(b"\0")
            for n in names:
                if not n:
                    continue
                path = n.decode("utf-8", "surrogateescape")
                data = git(a.repo, "show", "%s:%s" % (c, path), check=False).stdout
                status, findings = scan_blob(det, data, a.fake_marker, a.max_bytes)
                blocking, suspects, allowed, expired_hits, _ = decide(path, findings, allow, expired, a.strict)
                key = (path, tuple(sorted(set((r, ln) for r, ln in blocking))))
                if blocking:
                    if key in seen:
                        continue
                    seen.add(key)
                    refused += 1
                    if listed < MAX_LISTED:
                        report_file(err, path, blocking, [], [], [], commit=safeout.digest12(c))
                        listed += 1
                elif suspects or allowed or expired_hits:
                    report_file(err, path, [], suspects, allowed, expired_hits)
    if refused:
        if refused > listed:
            say(err, "git-gate: more-not-listed", count=refused - listed)
        err.write("git-gate: push refused: a pushed commit cannot lose one file; remove the secret from history or add an allowlist entry with a ticket and a date\n")
        return 0 if a.report_only else 1
    return 0


def main(argv=None, stdin=None, stderr=None):
    ap = argparse.ArgumentParser(description="Secret gate for git hooks.")
    ap.add_argument("hook", choices=["pre-commit", "pre-push"])
    ap.add_argument("remote", nargs="?")
    ap.add_argument("url", nargs="?")
    ap.add_argument("--repo", default=".")
    ap.add_argument("--allowlist")
    ap.add_argument("--strict", action="store_true", help="D3 findings block too")
    ap.add_argument("--report-only", action="store_true", help="report, never unstage or refuse")
    ap.add_argument("--fake-marker", default="FAKE")
    ap.add_argument("--max-bytes", type=int, default=20 * 1024 * 1024)
    a = ap.parse_args(argv)
    err = stderr or sys.stderr
    try:
        a.repo = git(a.repo, "rev-parse", "--show-toplevel").stdout.decode().strip()
        today = datetime.date.today().isoformat()
        allow, expired = load_allowlist(a.allowlist or os.path.join(a.repo, ".git-gate-allowlist.json"), today)
        det = detect.load_detectors()
        if a.hook == "pre-commit":
            return pre_commit(a, det, allow, expired, err)
        return pre_push(a, det, allow, expired, err, stdin or sys.stdin)
    except (GateError, safeout.Unsafe) as e:
        err.write("git-gate: stopped (%s): nothing was allowed\n" % e.__class__.__name__)
        return 2


if __name__ == "__main__":
    sys.exit(main())
