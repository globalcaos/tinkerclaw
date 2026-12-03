#!/usr/bin/env python3
"""Does a Bash command start a heavy local build or test suite? (guard-local-builds.sh, 2026-11-28)

    python3 local_builds.py --match "<command>"    prints the heavy simple command, or nothing
    python3 local_builds.py --hub                  exit 0 when the minion hub answers and another
                                                   machine than this one's own minion is online

Heavy: `node …/run-vitest.mjs`, `vitest`, `pnpm build`, `pnpm test` (and their `build:*`, `test:*`
siblings, with npm and yarn too), `tsc -b`, `vite build`, `tsdown`, behind wrappers (`env`, `nice`,
`timeout`, `npx`, `pnpm exec`, `bash -c "…"`) and anywhere in a chain (`cd x && pnpm test`).
Not heavy: the word in an argument (`grep vitest`, `cat test/vitest/x.ts`), a quoted string or a heredoc
body that only mentions it, and anything run through `minion`.
"""
import json
import os
import re
import shlex
import sys
import urllib.request

SEPARATORS = {";", "&&", "||", "|", "&", "|&", ";;", "(", ")", "\n"}
KEYWORDS = {"{", "}", "!", "if", "then", "elif", "else", "while", "until", "do"}
WRAPPERS_PLAIN = {"time", "nohup", "exec", "command", "builtin", "stdbuf", "chrt", "taskset"}
SHELLS = {"bash", "sh", "zsh", "dash"}
RUNNERS = {"pnpm", "npm", "yarn", "bun"}
X_RUNNERS = {"npx", "pnpx", "bunx"}
MINION = {"minion", "minionctl.py", "minion-offload", "run-briefs-minion.sh", "minion-build.sh"}
SCRIPT_RE = re.compile(r"^(build|test)(:.*)?$")
ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")


def strip_heredocs(cmd):
    """Drop heredoc bodies under a quoted or bare delimiter, unless a shell reads them."""
    out, end = [], None
    for line in cmd.split("\n"):
        if end is not None:
            if line.strip() == end:
                end = None
            continue
        out.append(line)
        m = re.search(r"(?<!<)<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1", line)
        if m and not re.search(r"\b(bash|sh|zsh|dash)\b[^<]*<<", line):
            end = m.group(2)
    return "\n".join(out)


def tokens(cmd):
    """Shell words and operators. Unquoted newlines become ';'. None when the text does not parse."""
    marked, q, i = [], None, 0
    while i < len(cmd):
        c = cmd[i]
        if q:
            if c == "\\" and q == '"' and i + 1 < len(cmd):
                marked.append(cmd[i:i + 2])
                i += 2
                continue
            if c == q:
                q = None
        elif c == "\\" and i + 1 < len(cmd):
            marked.append(cmd[i:i + 2])
            i += 2
            continue
        elif c in "'\"":
            q = c
        elif c == "\n":
            c = " ; "
        elif c == "#" and (i == 0 or cmd[i - 1] in " \t;&|("):
            j = cmd.find("\n", i)
            i = len(cmd) if j < 0 else j
            continue
        marked.append(c)
        i += 1
    lex = shlex.shlex("".join(marked), posix=True, punctuation_chars=";&|()")
    lex.whitespace_split = True
    lex.commenters = ""
    try:
        return list(lex)
    except ValueError:
        return None


def simple_commands(cmd):
    """The simple commands of a command line, as word lists, outermost first."""
    toks = tokens(strip_heredocs(cmd))
    if toks is None:
        return []
    out, cur = [], []
    for t in toks:
        if t in SEPARATORS or (t and set(t) <= set(";&|()")):
            if cur:
                out.append(cur)
            cur = []
        else:
            cur.append(t)
            # A command substitution inside a word still runs: "$(pnpm test)".
            for inner in re.findall(r"\$\(([^()]*)\)", t):
                out.extend(simple_commands(inner))
    if cur:
        out.append(cur)
    return out


def _unwrap(words):
    """Drop assignments and wrappers in front of the real program."""
    w = list(words)
    while w:
        h = os.path.basename(w[0])
        if ASSIGN_RE.match(w[0]) or w[0] in KEYWORDS:
            w = w[1:]
        elif h in WRAPPERS_PLAIN:
            w = w[1:]
            while w and w[0].startswith("-"):
                w = w[1:]
        elif h == "env":
            w = w[1:]
            while w and (w[0].startswith("-") or ASSIGN_RE.match(w[0])):
                w = w[2:] if w[0] in ("-u", "-C", "--chdir", "--unset") else w[1:]
        elif h in ("nice", "ionice"):
            w = w[1:]
            while w and w[0].startswith("-"):
                w = w[2:] if w[0] in ("-n", "-c", "-p", "--adjustment", "--class", "--classdata") else w[1:]
        elif h == "timeout":
            w = w[1:]
            while w and w[0].startswith("-"):
                w = w[2:] if w[0] in ("-s", "-k", "--signal", "--kill-after") else w[1:]
            w = w[1:]            # the duration
        elif h in ("sudo", "doas"):
            w = w[1:]
            while w and w[0].startswith("-"):
                w = w[2:] if w[0] in ("-u", "-g", "-C", "-D") else w[1:]
        else:
            break
    return w


RUNNER_OPTS_WITH_VALUE = {"-C", "--dir", "--filter", "-F", "--workspace", "-w", "--prefix", "--cwd", "--config",
                          "--reporter", "--loglevel", "--filter-prod", "--test-pattern"}


def heavy(words, depth=0):
    """True when this simple command starts a heavy build or test run."""
    if depth > 6:
        return False
    w = _unwrap(words)
    if not w:
        return False
    h = os.path.basename(w[0])
    args = w[1:]
    if h in MINION or (h.startswith("python") and any(os.path.basename(a) in MINION for a in args[:3])):
        return False
    if h in ("vitest", "tsdown"):
        return True
    if h == "vite":
        return next((a for a in args if not a.startswith("-")), None) == "build"
    if h == "tsc":
        return any(a in ("-b", "--build") for a in args)
    if h in ("node", "bun", "tsx", "deno"):
        if h == "bun" and args and not args[0].startswith("-") and not args[0].endswith((".js", ".mjs", ".ts")):
            return _runner(h, args, depth)
        return any(os.path.basename(a) == "run-vitest.mjs" for a in args if a != "--")
    if h in X_RUNNERS:
        rest = list(args)
        while rest and rest[0].startswith("-"):
            rest = rest[2:] if rest[0] in ("-p", "--package") else rest[1:]
        return heavy(rest, depth + 1)
    if h in RUNNERS:
        return _runner(h, args, depth)
    if h in SHELLS:
        for i, a in enumerate(args):
            if a == "-c" or (a.startswith("-") and not a.startswith("--") and "c" in a[1:]):
                if i + 1 < len(args):
                    return any(heavy(c, depth + 1) for c in simple_commands(args[i + 1]))
                return False
        script = next((a for a in args if not a.startswith("-")), None)
        return bool(script) and os.path.basename(script) == "run-vitest.mjs"
    return False


def _runner(h, args, depth):
    rest = list(args)
    while rest and rest[0].startswith("-"):
        rest = rest[2:] if rest[0] in RUNNER_OPTS_WITH_VALUE else rest[1:]
    if not rest:
        return False
    sub, more = rest[0], rest[1:]
    if sub in ("exec", "dlx", "x"):
        while more and more[0].startswith("-"):
            more = more[1:]
        return heavy(more, depth + 1)
    if sub in ("run", "run-script"):
        while more and more[0].startswith("-"):
            more = more[2:] if more[0] in RUNNER_OPTS_WITH_VALUE else more[1:]
        return bool(more) and bool(SCRIPT_RE.match(more[0]))
    if sub in ("t", "tst") and h == "npm":
        return True
    if SCRIPT_RE.match(sub):
        return True
    if sub in ("vitest", "tsdown", "tsc", "vite"):    # pnpm runs a package's binary by name
        return heavy(rest, depth + 1)
    return False


def match(cmd):
    """The first heavy simple command of cmd, as text, or None. MINION_LOCAL_OK=1 anywhere lets it all pass."""
    for words in simple_commands(cmd):
        if any(re.fullmatch(r"(export\s+)?MINION_LOCAL_OK=1", x) for x in words):
            return None
        if heavy(words):
            return runnable(words)
    return None


def runnable(words):
    """The simple command as text a `minion test -- …` line can run: no leading keyword, and leading
    assignments behind `env`."""
    w = list(words)
    while w and w[0] in KEYWORDS:
        w = w[1:]
    if w and ASSIGN_RE.match(w[0]):
        w = ["env"] + w
    return " ".join(shlex.quote(x) for x in w)


def hub_can_take(timeout=2.0):
    """True when the hub answers and a machine other than this one's own minion is online."""
    url = (os.environ.get("MINION_HUB_URL") or "http://127.0.0.1:7606").rstrip("/") + "/v1/hosts"
    tok_file = os.path.expanduser(os.environ.get("MINION_HUB_TOKEN_FILE") or "~/.config/minion-hub/hub.token")
    try:
        with open(tok_file) as f:
            tok = f.readline().strip()
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + tok})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            hosts = json.loads(r.read().decode("utf-8"))["hosts"]
    except Exception:
        return False
    return any(h.get("online") and not h.get("local") and not h.get("drain") for h in hosts)


def main(argv):
    if len(argv) == 2 and argv[0] == "--match":
        m = match(argv[1])
        if m:
            print(m)
        return 0
    if argv == ["--hub"]:
        return 0 if hub_can_take() else 1
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
