#!/usr/bin/env python3
"""What a Bash command will actually run, and where (guard-blanket-stage.sh, 2026-10-03).

Reads the command on stdin and prints two things:
  line 1     the folder its `cd` chain lands in before its first `git` (the hook's cwd when there is no cd, or
             when a cd target cannot be known, e.g. it contains $ or a backtick)
  line 2...  the command with data blanked: heredoc bodies under a quoted delimiter (unless a shell reads them,
             `bash <<'EOF'` runs its body) and quoted strings. Double quotes that hold a command substitution are
             kept, because "$(...)" runs.

Why: the guard took the repo from the hook's cwd unless `git -C` was used, and matched the whole command text.
On 2026-10-03 that blocked a cd into a fresh repo, blocked a note that only mentioned a blanket stage, and would
have ALLOWED a blanket stage cd'd into a repo holding another session's work when the starting repo was clean.
"""
import os
import re
import sys

SQ = "'"
DQ = '"'


def blank_quotes(text: str) -> str:
    """Blank quoted strings in one left-to-right pass, the way the shell reads them.

    2026-10-05: two separate regex passes (single quotes first) paired the apostrophe in a double-quoted
    commit message ("session's") with a later --format='%h', tore the message open and exposed the
    blanket stage it quoted. Double quotes holding a command substitution are kept, because "$(...)" runs.
    """
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if c == "\\" and i + 1 < n:
            out.append(text[i : i + 2])
            i += 2
        elif c == SQ:
            j = text.find(SQ, i + 1)
            j = n if j < 0 else j
            out.append(SQ + SQ)
            i = j + 1
        elif c == DQ:
            j = i + 1
            while j < n and text[j] != DQ:
                j += 2 if text[j] == "\\" else 1
            body = text[i + 1 : min(j, n)]
            out.append(text[i : j + 1] if ("$(" in body or "`" in body) else DQ + DQ)
            i = j + 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def shape(cmd: str, cwd: str) -> tuple[str, str]:
    out, end = [], None
    for line in cmd.split("\n"):
        if end is not None:
            if line.strip() == end:
                end = None
            continue
        out.append(line)
        m = re.search(r"(?<!<)<<-?\s*(['\"])([A-Za-z_][A-Za-z0-9_]*)\1", line)
        if m and not re.search(r"\b(bash|sh|zsh|dash)\b[^<]*<<", line):
            end = m.group(2)
    runs = "\n".join(out)

    data = blank_quotes(runs)

    first_git = re.search(r"(?:^|[\s;&|(])git\s", runs)
    head = runs[: first_git.start() if first_git else len(runs)]
    here = cwd
    # 2026-10-05: "W=<worktree>; cd $W && git add -A" fell back to the cwd and blamed the session's own repo.
    # Literal NAME=value assignments made earlier in the command (and $HOME) now expand in a cd target;
    # a value holding $ or a backtick stays unknown, so its cd still falls back to the cwd.
    known = {"HOME": os.path.expanduser("~")}
    step = re.compile(
        r"(?:^|[;&|(\n]\s*)(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:\"([^\"$`]*)\"|'([^']*)'|([^\s;&|)$`'\"]+))(?=[\s;&|)]|$)"
        r"|(?:^|[;&|(\n]\s*)cd\s+(?:\"([^\"]*)\"|'([^']*)'|([^\s;&|)]+))"
    )
    for m in step.finditer(head):
        if m.group(1):
            v = m.group(2) if m.group(2) is not None else m.group(3) if m.group(3) is not None else m.group(4)
            known[m.group(1)] = os.path.expanduser(v)
            continue
        if m.group(6) is not None:
            d = m.group(6)  # single-quoted: literal, no expansion
        else:
            d = m.group(5) if m.group(5) is not None else (m.group(7) or "~")
            d = re.sub(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)",
                       lambda v: known.get(v.group(1) or v.group(2), v.group(0)), d)
        if "$" in d or "`" in d:
            here = cwd  # unknown target: fall back to the cwd, as before this helper existed
            continue
        here = os.path.normpath(os.path.join(here, os.path.expanduser(d)))
    return here, data


if __name__ == "__main__":
    where, data = shape(sys.stdin.read(), os.getcwd())
    print(where)
    print(data)
