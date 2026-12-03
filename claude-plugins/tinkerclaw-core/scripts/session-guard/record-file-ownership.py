#!/usr/bin/env python3
"""PostToolUse(Edit|Write|MultiEdit) — record which session touched which file.

WHY
---
With several Claude Code sessions on one working tree, "is this dirty file mine?" was answered by
INFERENCE every time — mtimes, guesswork, and a running commentary about "peer WIP". Inference is
slow and it is sometimes wrong: on 2026-08-05 a defect was nearly filed against a file that was
simply mid-save in another session.

This makes it a lookup. Every Edit/Write appends one line to a shared ledger, so any session can ask
who owns a path instead of deducing it. Consumed by guard-blanket-stage.sh (to decide whether a
blanket `git add` would sweep a neighbour) and by whose-file.sh (for a human or an agent).

Append-only JSONL, one write per edit, outside ~/.claude so it is visible to every session
regardless of cwd — including the TinkerClaw chat workers. The ledger lives in the state dir:
$OPENCLAW_STATE_DIR (a leading ~ expanded), else ~/.openclaw, the same rule as hook-common.mjs.

WHY THIS IS PYTHON AND NOT A SHELL WRAPPER
------------------------------------------
It was a .sh that piped the hook payload into `python3 - "$LEDGER" <<'PY' … PY <<<"$INPUT"`. That is
two stdin redirections on one command: the here-string wins, Python reads the JSON payload as its
program, dies on a syntax error, and `2>/dev/null` swallows it. The recorder had never written a
single row and looked installed. A hook whose failure mode is silence must not also be the component
that decides whether other work is safe — so the wrapper is gone and the program owns its own stdin.

NEVER blocks. A PostToolUse hook that can fail an edit would be a worse problem than the one it
solves, so every path here exits 0.
"""

import json
import os
import subprocess
import sys
import time

STATE_DIR = os.path.expanduser((os.environ.get("OPENCLAW_STATE_DIR") or "").strip() or "~/.openclaw")
LEDGER = os.path.join(STATE_DIR, "data", "session-file-ownership.jsonl")


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        return 0

    path = (payload.get("tool_input") or {}).get("file_path") or ""
    if not path:
        return 0

    # THE SESSION ID COMES FROM THE PAYLOAD, NOT THE ENVIRONMENT.
    # `CLAUDE_SESSION_ID` is not set in a hook process — verified by probing a live PostToolUse
    # payload, which carries session_id / transcript_path / cwd / effort as JSON fields. The first
    # version read the env var, so every row was written with session "" and the ledger could not
    # tell any two sessions apart: it recorded faithfully and attributed nothing. The end-to-end
    # test passed anyway because the test set the env var the real harness does not — a fixture
    # asserting the shape the code expected rather than the shape the caller sends.
    sid = (payload.get("session_id")
           or os.environ.get("CLAUDE_CODE_SESSION_ID")
           or os.environ.get("CLAUDE_SESSION_ID")
           or "")

    # Record the path as git sees it (repo-relative), because that is what `git status` reports and
    # what the guard compares against. An absolute path would never match and the guard would think
    # every file was foreign — a false positive that would make the guard useless and then ignored.
    repo, rel = "", path
    try:
        d = os.path.dirname(path) or "."
        repo = subprocess.run(
            ["git", "-C", d, "rev-parse", "--show-toplevel"],
            capture_output=True, text=True, timeout=5,
        ).stdout.strip()
        if repo:
            rel = os.path.relpath(path, repo)
            # `git -C <dir> rev-parse --show-toplevel` answers for the DIRECTORY, so a file that
            # merely sits next to a repo gets attributed to it with a "../.." path that no
            # `git status` will ever emit. Seen for real: a memory file under ~/.claude recorded
            # against the ~/.openclaw repo. If the file is not inside the repo, it has no repo.
            if rel.startswith(".."):
                repo, rel = "", path
    except Exception:
        pass

    row = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "session": sid,
        "repo": repo,
        "path": rel,
        "abs": path,
    }
    try:
        os.makedirs(os.path.dirname(LEDGER), exist_ok=True)
        # One write() per line keeps each append atomic under O_APPEND, so concurrent sessions can
        # never interleave inside a JSON object — the same reason the engram writer does it this way.
        with open(LEDGER, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
