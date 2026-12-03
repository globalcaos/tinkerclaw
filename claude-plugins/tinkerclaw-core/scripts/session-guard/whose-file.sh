#!/bin/bash
# whose-file.sh [<path> …]  — who edited this, and is it mine?
#
# Replaces the inference that used to precede every commit in a shared tree ("this looks like the
# peer's, I'll leave it"). Reads the ledger written by record-file-ownership.py.
#
# With no arguments it triages every dirty file in the current repo into MINE / ANOTHER SESSION'S /
# NO RECORD, which is the question actually being asked before a commit.
#
# The classification rule is NOT implemented here — it lives in ownership.py, shared with
# guard-blanket-stage.sh and ORCA's contention pre-flight. This file is the human entry point: it
# resolves arguments to repo-relative paths and prints.

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ $# -eq 0 ]; then
  REPO=$(git rev-parse --show-toplevel 2>/dev/null)
  [ -z "$REPO" ] && { echo "not a git repo"; exit 0; }
  exec python3 "$DIR/ownership.py" triage "$REPO"
fi

python3 - "$DIR/ownership.py" "$@" <<'PY'
import os, subprocess, sys, importlib.util

mod_path, args = sys.argv[1], sys.argv[2:]
spec = importlib.util.spec_from_file_location("ownership", mod_path)
own = importlib.util.module_from_spec(spec)
spec.loader.exec_module(own)

me = os.environ.get("CLAUDE_SESSION_ID", "")
by_repo = {}
for a in args:
    d = os.path.dirname(os.path.abspath(a)) or "."
    try:
        repo = subprocess.run(["git", "-C", d, "rev-parse", "--show-toplevel"],
                              capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception:
        repo = ""
    rel = os.path.relpath(os.path.abspath(a), repo) if repo else a
    by_repo.setdefault(repo, []).append(rel)

for repo, rels in by_repo.items():
    for path, verdict, owners in own.classify(repo, rels):
        if verdict == own.MINE:
            print(f"  {path}\n      THIS SESSION")
        elif verdict == own.ATTRIBUTED:
            print(f"  {path}\n      {own.reason(verdict, owners)}  — do not stage")
        else:
            print(f"  {path}\n      NO RECORD — edited outside a hooked session, or before the ledger existed")
PY
