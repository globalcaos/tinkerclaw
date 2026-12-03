#!/usr/bin/env python3
"""The ONE predicate for "is this dirty file another session's?".

Three callers need this answer — guard-blanket-stage.sh before a blanket stage, whose-file.sh for a
human or an agent, and ORCA's Phase-0 contention pre-flight. They must never each carry their own
version of it: two rules for "the same" set diverge silently, and the one that disagrees with the
guard is the one that gets believed right before a bad commit.

So the rule lives here once, and the answer has three values rather than two:

    MINE        this session recorded the edit
    ATTRIBUTED  another session recorded it -- never stage it
    UNRECORDED  nobody recorded it: predates the ledger, or was edited outside a hooked session

ATTRIBUTED and UNRECORDED are both "not mine", but they are not the same claim. Callers that treat
them identically become superstitious; callers that ignore UNRECORDED become unsafe. The distinction
is the caller's to make, so this returns it rather than collapsing it.

CLI
    ownership.py foreign <repo> [--session SID] [path ...]
                                             TSV "path<TAB>reason" for paths that are not mine
                                             (no paths given = every dirty file in the repo)
    ownership.py triage  <repo> [--session SID]
                                             human-readable MINE / OTHERS / NO RECORD split

--session matters. CLAUDE_SESSION_ID is NOT set in a hook process; the session id arrives as a field
in the hook payload. Callers that have it must pass it, because with an empty session id nothing is
ever MINE and every caller degrades to "everything is foreign".
"""

import json
import os
import subprocess
import sys

# Same path rule as record-file-ownership.py (the writer): $OPENCLAW_STATE_DIR, else ~/.openclaw.
STATE_DIR = os.path.expanduser((os.environ.get("OPENCLAW_STATE_DIR") or "").strip() or "~/.openclaw")
LEDGER = os.path.join(STATE_DIR, "data", "session-file-ownership.jsonl")

MINE = "mine"
ATTRIBUTED = "attributed"
UNRECORDED = "unrecorded"


def current_session():
    """Who am I?

    Two different sources, because there are two different callers:
      - a HOOK gets `session_id` as a field in its JSON payload and passes it in explicitly;
      - a COMMAND run inside a session (whose-file.sh, an ORCA pre-flight agent shelling out) reads
        the environment, where Claude Code exports CLAUDE_CODE_SESSION_ID.

    The name matters and was got wrong once: the first version read CLAUDE_SESSION_ID, which is not
    exported by anything, so every CLI invocation ran with an empty identity — under which no file
    is ever MINE and `whose-file.sh` cheerfully reported this session's own edits as another
    session's. An identity check that silently resolves to "nobody" does not fail, it lies.
    """
    return os.environ.get("CLAUDE_CODE_SESSION_ID") or os.environ.get("CLAUDE_SESSION_ID") or ""


def resolve_repo(repo):
    """Normalise a repo argument to the absolute worktree root.

    The ledger stores the absolute root (that is what `rev-parse --show-toplevel` returns in the
    recorder), so every lookup must compare against the same spelling. Passing "." or a relative
    path — which is exactly what a human types, and what a caller like ORCA may forward — matched no
    rows at all, and the tool answered NO RECORD for 1874 files including one this session had just
    written and committed. Not an error, not empty output: a confident, complete, wrong answer.
    """
    try:
        top = subprocess.run(
            ["git", "-C", repo or ".", "rev-parse", "--show-toplevel"],
            capture_output=True, text=True, timeout=10,
        ).stdout.strip()
        return top or os.path.abspath(repo or ".")
    except Exception:
        return os.path.abspath(repo or ".")


def dirty_paths(repo):
    """Every path git considers dirty, at FILE granularity.

    -uall, not the default -unormal. Plain `--porcelain` collapses an untracked directory to a
    single entry ("scripts/session-guard/") while the ledger records the files inside it. Those two
    spellings can never compare equal, so a directory a session created entirely by itself read as
    another session's forever.
    """
    try:
        out = subprocess.run(
            ["git", "-C", repo, "status", "--porcelain", "-uall"],
            capture_output=True, text=True, timeout=15,
        ).stdout
    except Exception:
        return []
    paths = []
    for line in out.splitlines():
        if not line.strip():
            continue
        p = line[3:].strip()
        # A rename is reported as "old -> new"; the new name is the one on disk.
        if " -> " in p:
            p = p.split(" -> ", 1)[1]
        paths.append(p.strip('"'))
    return paths


def load_ledger(repo):
    """-> (paths_by_session, all_sessions_by_path) restricted to one repo."""
    by_session, by_path = {}, {}
    try:
        with open(LEDGER, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                if repo and r.get("repo") != repo:
                    continue
                sid, path = r.get("session") or "", r.get("path")
                if not path:
                    continue
                # A row with no session id cannot attribute anything to anyone, so it is not
                # evidence — it is a gap. Counting it as an owner is worse than dropping it: a file
                # this session edited would show a *second* owner "?" and read as contended forever.
                # (Rows written before the recorder learned to read session_id from the payload are
                # all like this. They are unusable data, not a second party.)
                if not sid:
                    continue
                by_session.setdefault(sid, set()).add(path)
                by_path.setdefault(path, {}).setdefault(sid, 0)
                by_path[path][sid] += 1
    except FileNotFoundError:
        pass
    return by_session, by_path


def classify(repo, paths=None, session=None):
    """-> list of (path, verdict, owners) for the given paths (default: every dirty path)."""
    if session is None:
        session = current_session()
    repo = resolve_repo(repo)
    if paths is None:
        paths = dirty_paths(repo)
    _, by_path = load_ledger(repo)

    out = []
    for p in paths:
        owners = by_path.get(p) or {}
        if session and session in owners:
            # Recorded by me. If another session ALSO touched it, that is contention, not ownership:
            # my having edited it does not make their concurrent edit safe to sweep.
            others = [s for s in owners if s != session]
            out.append((p, ATTRIBUTED if others else MINE, others))
        elif owners:
            out.append((p, ATTRIBUTED, sorted(owners)))
        else:
            out.append((p, UNRECORDED, []))
    return out


def reason(verdict, owners):
    if verdict == ATTRIBUTED and owners:
        return "session " + ", ".join(o[:8] or "?" for o in owners)
    if verdict == ATTRIBUTED:
        return "another session"
    return "no record"


def main(argv):
    if len(argv) < 3:
        print(__doc__.strip().split("CLI")[-1].strip(), file=sys.stderr)
        return 2
    cmd, repo, rest = argv[1], argv[2], list(argv[3:])

    session = None
    if "--session" in rest:
        i = rest.index("--session")
        session = rest[i + 1] if i + 1 < len(rest) else ""
        del rest[i:i + 2]

    if cmd == "foreign":
        rows = classify(repo, rest or None, session=session)
        for p, verdict, owners in rows:
            if verdict != MINE:
                print(f"{p}\t{reason(verdict, owners)}")
        return 0

    if cmd == "triage":
        rows = classify(repo, session=session)
        repo = resolve_repo(repo)  # print the root the answer is actually about, not "."
        if not rows:
            print("clean tree — nothing to attribute")
            return 0
        mine = [p for p, v, _ in rows if v == MINE]
        others = [(p, o) for p, v, o in rows if v == ATTRIBUTED]
        unknown = [p for p, v, _ in rows if v == UNRECORDED]
        print(f"{repo}  —  {len(rows)} dirty file(s)\n")
        if mine:
            print(f"MINE ({len(mine)}) — safe to stage:")
            for p in mine:
                print(f"   {p}")
            print(f"\n   git -C {repo} add -- " + " ".join(mine[:8]) + ("" if len(mine) <= 8 else " …"))
        if others:
            print(f"\nANOTHER SESSION'S ({len(others)}) — do not stage:")
            for p, o in others:
                print(f"   {p}   ({reason(ATTRIBUTED, o)})")
        if unknown:
            print(f"\nNO RECORD ({len(unknown)}) — predates the ledger or edited outside a hooked session:")
            for p in unknown:
                print(f"   {p}")
            print("   Treat as another session's unless you know otherwise.")
        return 0

    print(f"unknown command: {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
