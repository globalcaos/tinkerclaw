#!/usr/bin/env python3
"""Turn something a person wants from TinkerClaw (a fix, a new feature, a different look) into a pull request.

The upstream repo takes requests as pull requests (issues are off). A request-only PR adds one file,
docs/requests/<date>-<slug>.md, whose text is also the PR description; it can carry the agent's working
patch as evidence. A PR that carries code pushes the caller's own branch and uses the request as its
description. Every PR filed here goes into a small local ledger so `status` can follow it.

  change_request.py similar "words"                                  open/closed PRs that may match
  change_request.py template --kind bug|improvement --title "..." --out FILE [--patch DIFF]
                                                                     skeleton, environment filled in
  change_request.py draft --kind K --title "..." --need "..." [--patch DIFF] [--setting KEY] [--offline]
                                                                     private, anonymous draft for one wish (default)
  change_request.py check FILE [--fix]                               required sections + privacy scan (--fix redacts)
  change_request.py where                                            is this bundled skill the one agents load?
  change_request.py submit FILE --yes [--local WHERE] [--branch BRANCH --repo-dir DIR]
                                                                     file it (only after the human said yes)
  change_request.py record URL [--title T] [--local WHERE]           remember a PR filed through the link
  change_request.py status [--json]                                  this clone's PRs and the maintainers' verdict

The maintainers answer with one fixed verdict line (docs/requests/README.md):
  merged | merged as setting <key> | rebuilt from your idea | not taken: <why>

Without a GitHub login (`gh auth status` fails), submit prints a github.com link that opens the request
as a new file; GitHub forks the repo and proposes the PR when the person clicks it. Python stdlib + gh.
"""

import argparse
import base64
import datetime as dt
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import time
import urllib.parse

UPSTREAM = os.environ.get("TINKERCLAW_UPSTREAM", "globalcaos/tinkerclaw")
REQUEST_DIR = "docs/requests"
SKILL = "tinkerclaw-change-request"
# Footer on every PR body filed here; `status` uses it to find this clone's PRs on GitHub.
MARKER = "Filed by a TinkerClaw agent"

SECTIONS = {
    "bug": ["What happened", "What I expected", "Steps to reproduce", "Evidence", "Proposed change", "Environment",
            "Done when"],
    "improvement": ["What I want", "Why it matters", "What happens today", "Proposed change", "Environment", "Done when"],
}
HINTS = {
    "What happened": "The exact symptom, in one or two sentences. Name the command, page or message.",
    "What I expected": "What should have happened instead.",
    "Steps to reproduce": "1. ...\n2. ...\n3. ... (from a fresh start; say how often it happens)",
    "Evidence": "The exact error text or log lines (trimmed, private data removed). Paths relative to the repo.",
    "What I want": "What the person can do or see once this exists, in one or two sentences.",
    "Why it matters": "Who it helps and how often the need comes up.",
    "What happens today": "The current behavior, and the local patch or workaround in use.",
    "Proposed change": "Where in the code or docs, if known; a setting name if it fits as one. Say 'unknown' rather than guess.",
    "Done when": "A check anyone can run that proves the request is met.",
}
PLACEHOLDER = "TODO:"
PATCH_SECTION = "Working patch"

# Private data that must never reach a public PR. Each: (label, regex).
PRIVATE = [
    ("email address", r"[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com)[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),
    ("phone number", r"(?<![\w.])\+\d{1,3}[ \d]{7,14}\d\b"),
    ("private IP address", r"\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b"),
    ("home path with a user name", r"(?:/home/|/Users/|C:\\Users\\)[A-Za-z0-9._-]+"),
    ("API key or token", r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})"),
    ("bearer or JWT token", r"(?:[Bb]earer\s+[A-Za-z0-9._~+/=-]{20,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.)"),
    ("secret-looking assignment", r"(?i)\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{6,}"),
]

# What `sanitize` replaces by itself: values with a safe generic stand-in. Tokens and secret assignments are
# never auto-redacted: a patch that carries one touched a secret file, so it is refused and rewritten by hand.
REDACT = {
    "home path with a user name": "~",
    "email address": "<email>",
    "phone number": "<phone>",
    "private IP address": "<private-ip>",
}


def sanitize(text):
    """(clean text, {label: count} replaced, [(line, label)] still private). Deterministic and idempotent."""
    counts = {}
    for label, rx in PRIVATE:
        if label in REDACT:
            text, n = re.subn(rx, REDACT[label], text)
            if n:
                counts[label] = n
    left = [(n, label) for n, line in enumerate(text.splitlines(), 1) for label, rx in PRIVATE if re.search(rx, line)]
    return text, counts, left


# The maintainers' fixed verdict words, one per line of their reply. Order matters: the setting form
# must be tried before plain "merged". Trailing text after a separator (". thanks", ": see #12") is allowed.
_TAIL = r"(?:\s*[.:;,!\u2014\u2013-].*)?$"
VERDICTS = [
    ("setting", re.compile(r"^merged as setting\s+`?([A-Za-z0-9_.\-\[\]]+)`?" + _TAIL, re.I)),
    ("merged", re.compile(r"^merged" + _TAIL, re.I)),
    ("rebuilt", re.compile(r"^rebuilt from your idea" + _TAIL, re.I)),
    ("not-taken", re.compile(r"^not taken(?:\s*:\s*(.*))?$", re.I)),
]


def run(cmd, check=True, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if check and r.returncode != 0:
        raise SystemExit(f"failed: {' '.join(cmd[:4])}...\n{r.stderr.strip() or r.stdout.strip()}")
    return r


def user_bins_on_path(env=os.environ):
    """A clone's agent may install gh into ~/.local/bin without that folder being on PATH (a container
    image's PATH often stops at /bin). Look there too, so `gh` is found the same way the human finds it."""
    home_bin = os.path.join(os.path.expanduser("~"), ".local", "bin")
    parts = env.get("PATH", "").split(os.pathsep)
    if os.path.isdir(home_bin) and home_bin not in parts:
        env["PATH"] = os.pathsep.join([home_bin] + [p for p in parts if p])


def gh_ready():
    return shutil.which("gh") is not None and run(["gh", "auth", "status"], check=False).returncode == 0


def environment(repo_dir):
    rows = []
    if repo_dir and os.path.isdir(os.path.join(repo_dir, ".git")):
        sha = run(["git", "-C", repo_dir, "rev-parse", "--short", "HEAD"], check=False).stdout.strip()
        branch = run(["git", "-C", repo_dir, "rev-parse", "--abbrev-ref", "HEAD"], check=False).stdout.strip()
        dirty = run(["git", "-C", repo_dir, "status", "--porcelain"], check=False).stdout.strip()
        if sha:  # a clone owned by another user (a read-only /app) answers nothing: no empty row
            rows.append(f"- TinkerClaw commit: {sha} on {branch}{' (local changes)' if dirty else ''}")
    if not any(r.startswith("- TinkerClaw commit") for r in rows):
        version = package_version(repo_dir)
        if version:
            rows.append(f"- TinkerClaw version: {version} (package.json; no git commit readable)")
    if shutil.which("openclaw"):
        v = run(["openclaw", "--version"], check=False).stdout.strip().splitlines()
        if v:
            rows.append(f"- openclaw --version: {v[-1]}")
    rows.append(f"- OS: {platform.system()} {platform.release()} ({platform.machine()})")
    if shutil.which("node"):
        rows.append(f"- Node: {run(['node', '-v'], check=False).stdout.strip()}")
    rows.append("- Channel / model involved: TODO: e.g. Tinker web chat, WhatsApp; the model id if it matters")
    return "\n".join(rows)


def package_version(repo_dir):
    here = os.path.dirname(os.path.abspath(__file__))
    for d in [repo_dir, os.path.join(here, "..", "..", "..")]:
        try:
            with open(os.path.join(d or "", "package.json"), encoding="utf-8") as f:
                return json.load(f).get("version")
        except (OSError, ValueError):
            continue
    return None


def public_pr_search(words):
    """GitHub's search API answers without a login (a low rate limit), so a clone with no account can still see
    whether someone asked already. None when it cannot be reached."""
    import urllib.request
    q = urllib.parse.quote(f"repo:{UPSTREAM} is:pr {words}")
    req = urllib.request.Request(f"https://api.github.com/search/issues?q={q}&per_page=10",
                                 headers={"Accept": "application/vnd.github+json", "User-Agent": "tinkerclaw-change-request"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            items = json.load(r).get("items", [])
    except Exception:
        return None
    return [{"number": x["number"], "title": x["title"], "state": x["state"].upper(), "url": x["html_url"]} for x in items]


def read_text(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def slugify(title):
    s = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    return s[:50].rstrip("-") or "request"


def cmd_template(a):
    if os.path.exists(a.out):
        raise SystemExit(f"{a.out} exists; pick another path")
    lines = [f"# [{a.kind}] {a.title}", "", f"Kind: {a.kind}", ""]
    for sec in SECTIONS[a.kind]:
        body = environment(a.repo_dir) if sec == "Environment" else f"{PLACEHOLDER} {HINTS[sec]}"
        lines += [f"## {sec}", "", body, ""]
    if a.patch:
        diff = read_text(a.patch).rstrip("\n")
        fence = "````" if "```" in diff else "```"
        lines += [f"## {PATCH_SECTION}", "",
                  "The change the agent runs locally today, attached as evidence that it works. Not meant to be merged as is.",
                  "", f"{fence}diff", diff, fence, ""]
    with open(a.out, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print(f"wrote {a.out}: fill every {PLACEHOLDER} line, then run: check {a.out}")


def parse(text):
    m = re.match(r"#\s*\[(bug|improvement)\]\s*(.+)", text)
    if not m:
        return None, None, {}
    secs, cur = {}, None
    for line in text.splitlines():
        h = re.match(r"##\s+(.+?)\s*$", line)
        if h:
            cur = h.group(1)
            secs[cur] = []
        elif cur:
            secs[cur].append(line)
    return m.group(1), m.group(2).strip(), {k: "\n".join(v).strip() for k, v in secs.items()}


def problems(text):
    out = []
    kind, title, secs = parse(text)
    if not kind:
        return ["first line must be '# [bug] <title>' or '# [improvement] <title>'"]
    if len(title) < 10:
        out.append("title is too short to say what is wrong")
    for sec in SECTIONS[kind]:
        body = secs.get(sec, "")
        if not body:
            out.append(f"section '## {sec}' is missing or empty")
        elif PLACEHOLDER in body:
            out.append(f"section '## {sec}' still has a {PLACEHOLDER} line")
        elif sec != "Environment" and len(body) < 15:
            out.append(f"section '## {sec}' is too thin to act on")
    for n, line in enumerate(text.splitlines(), 1):
        for label, rx in PRIVATE:
            if re.search(rx, line):
                out.append(f"line {n}: looks like private data ({label}); remove or generalise it")
    return out


def cmd_check(a):
    text = read_text(a.file)
    if a.fix:
        clean, counts, _ = sanitize(text)
        if clean != text:
            with open(a.file, "w", encoding="utf-8") as f:
                f.write(clean)
            text = clean
        for label, n in counts.items():
            print(f"FIXED: {n} x {label} replaced with {REDACT[label]}")
    p = problems(text)
    for x in p:
        print("FIX:", x)
    if p:
        sys.exit(1)
    print("OK: specific enough and no private data found. Show it to your human before submit.")


def find_twins(words):
    """Open and closed upstream PRs matching `words`, or None when GitHub cannot be reached."""
    if gh_ready():
        r = run(["gh", "pr", "list", "-R", UPSTREAM, "--state", "all", "--search", words, "--limit", "10",
                 "--json", "number,title,state,url"])
        return json.loads(r.stdout or "[]")
    return public_pr_search(words)


def cmd_similar(a):
    rows = find_twins(a.words)
    if rows is None:
        q = urllib.parse.quote(f"is:pr {a.words}")
        print(f"GitHub not reachable without a login; search by hand: https://github.com/{UPSTREAM}/pulls?q={q}")
        return
    for x in rows:
        print(f"#{x['number']} [{x['state']}] {x['title']}  {x['url']}")
    if not rows:
        print("no matching PRs")


def gh_json(args):
    return json.loads(run(["gh", "api", *args]).stdout or "null")


# ---------------------------------------------------------------- ledger: the PRs this clone filed


LOCAL_ONLY = ("draft", "setting")  # ledger states that never reached GitHub


def ledger_path():
    explicit = os.environ.get("TINKERCLAW_REQUEST_LEDGER")
    if explicit:
        return explicit
    state = os.environ.get("OPENCLAW_STATE_DIR", "").strip() or os.path.expanduser("~/.openclaw")
    return os.path.join(state, f"{SKILL}.json")


def load_ledger():
    try:
        with open(ledger_path(), encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as e:
        raise SystemExit(f"cannot read the ledger {ledger_path()}: {e}")
    return data.get("requests", []) if isinstance(data, dict) else []


def save_ledger(entries):
    path = ledger_path()
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", opener=lambda name, flags: os.open(name, flags, 0o600)) as f:
        os.fchmod(f.fileno(), 0o600)
        json.dump({"version": 1, "requests": entries}, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def pr_number(url):
    m = re.search(r"/pull/(\d+)", url or "")
    return int(m.group(1)) if m else None


def remember(entry):
    entries = load_ledger()
    n, key = entry.get("number"), entry.get("draft")
    for old in entries:
        if (n and old.get("number") == n) or (key and old.get("draft") == key and not old.get("number")):
            old.update({k: v for k, v in entry.items() if v is not None})
            break
    else:
        entries.append(entry)
    save_ledger(entries)


def cmd_record(a):
    n = pr_number(a.url)
    if not n:
        raise SystemExit("record needs the PR link, e.g. https://github.com/<owner>/<repo>/pull/123")
    entries = load_ledger()
    # A request filed through the github.com link sits in the ledger without a number: fill it in.
    pending = [e for e in entries if not e.get("number") and e.get("state") not in LOCAL_ONLY
               and (not a.title or e.get("title") == a.title)]
    if len(pending) == 1 and not any(e.get("number") == n for e in entries):
        pending[0].update({"number": n, "url": a.url})
        if a.local:
            pending[0]["local"] = a.local
        save_ledger(entries)
    else:
        remember({"number": n, "url": a.url, "title": a.title, "local": a.local,
                  "filed": dt.date.today().isoformat()})
    print(f"remembered #{n}; `status` follows it from now on")


# ---------------------------------------------------------------- status: the maintainers' answer


def _clean(line):
    line = line.strip().lstrip(">").strip()
    line = re.sub(r"^[*_`\s]+|[*_`\s]+$", "", line)
    return re.sub(r"(?i)^verdict\s*:\s*", "", line).strip()


def parse_verdict(text):
    """The last fixed verdict line in `text`, as {"verdict": ..., ...}, or None for any other wording."""
    found = None
    for raw in (text or "").splitlines():
        line = _clean(raw)
        for kind, rx in VERDICTS:
            m = rx.match(line)
            if not m:
                continue
            if kind == "setting":
                found = {"verdict": "setting", "key": m.group(1)}
            elif kind == "not-taken":
                found = {"verdict": "not-taken", "why": (m.group(1) or "").strip() or "no reason given"}
            else:
                found = {"verdict": kind}
            break
    return found


def read_pr(number):
    """PR state plus the maintainers' verdict, read from replies by anyone but the PR's author."""
    r = run(["gh", "pr", "view", str(number), "-R", UPSTREAM, "--json",
             "number,title,url,state,author,comments,reviews"], check=False)
    if r.returncode != 0:
        return None
    pr = json.loads(r.stdout or "null") or {}
    author = (pr.get("author") or {}).get("login")
    replies = [(c.get("createdAt") or "", c) for c in pr.get("comments") or []]
    replies += [(c.get("submittedAt") or "", c) for c in pr.get("reviews") or []]
    theirs = [(when, c.get("body") or "") for when, c in replies
              if (c.get("author") or {}).get("login") != author and (c.get("body") or "").strip()]
    theirs.sort(key=lambda x: x[0])
    verdict = None
    for _, body in theirs:
        verdict = parse_verdict(body) or verdict
    return {"state": pr.get("state"), "title": pr.get("title"), "url": pr.get("url"),
            "verdict": verdict, "answered": bool(theirs)}


def next_steps(entry, verdict):
    """What the agent does now, for a final verdict. Ends with the one line for the human."""
    title = entry.get("title") or f"PR #{entry.get('number')}"
    local = entry.get("local")
    drop = f"remove your local patch ({local})" if local else "remove your local patch or workaround, if any"
    v = verdict["verdict"]
    if v == "merged":
        return [f"update TinkerClaw to a release that has it, then {drop}",
                f"tell your human: \"{title}\" is now part of TinkerClaw."]
    if v == "setting":
        return [f"update TinkerClaw to a release that has it, {drop}, then switch the setting `{verdict['key']}` on"
                f" (openclaw config get/set, or the Tinker settings)",
                f"tell your human: \"{title}\" is now a TinkerClaw setting, and it is switched on."]
    if v == "rebuilt":
        return [f"update TinkerClaw, check the maintainers' version does what your human asked, then {drop}",
                f"tell your human: TinkerClaw now does \"{title}\", built its own way from their idea."]
    return [f"keep your local patch if it still serves your human; do not file the same request again",
            f"tell your human: \"{title}\" was not taken upstream: {verdict['why']}"]


def adopt_from_github(entries):
    """Add this human's own PRs on GitHub that the ledger misses: filed by this skill or by the link."""
    r = run(["gh", "pr", "list", "-R", UPSTREAM, "--author", "@me", "--state", "all", "--limit", "50",
             "--json", "number,title,url,body"], check=False)
    if r.returncode != 0:
        return False
    known = {e.get("number") for e in entries if e.get("number")}
    pending = {e.get("title"): e for e in entries
               if not e.get("number") and e.get("title") and e.get("state") != "setting"}
    changed = False
    for pr in json.loads(r.stdout or "[]"):
        if pr["number"] in known:
            continue
        title = re.sub(r"^\[(?:bug|improvement)\]\s*", "", pr.get("title") or "")
        if title in pending:
            pending.pop(title).update({"number": pr["number"], "url": pr["url"]})
        elif MARKER in (pr.get("body") or ""):
            entries.append({"number": pr["number"], "url": pr["url"], "title": title, "filed": None})
        else:
            continue
        changed = True
    return changed


def cmd_status(a):
    entries = load_ledger()
    online = gh_ready()
    changed = adopt_from_github(entries) if online else False
    report = []
    for e in entries:
        row = {"number": e.get("number"), "title": e.get("title"), "url": e.get("url"),
               "state": None, "verdict": e.get("verdict"), "new": False, "do": []}
        if e.get("state") == "setting":
            row["state"] = "SETTING"
            row["verdict"] = {"verdict": "setting", "key": e.get("setting")}
        elif not e.get("number") and e.get("state") == "draft":
            row["state"] = "DRAFT"
            row["do"] = [f"private draft in {e.get('folder')}: fill it, run check, show it to your human;"
                         " submit only after their yes"]
        elif not e.get("number"):
            row["state"] = "LINK-GIVEN"
            row["do"] = ["if your human filed it through the link, run: record <PR link>"]
        elif not online:
            row["state"] = "UNKNOWN"
            row["do"] = [f"no GitHub login here; open {e.get('url')} or ask your human to log in (gh auth login)"]
        else:
            pr = read_pr(e["number"])
            if pr is None:
                row["state"] = "UNREADABLE"
            else:
                row["state"] = pr["state"]
                verdict = pr["verdict"]
                if not verdict and pr["state"] == "MERGED":
                    verdict = {"verdict": "merged"}
                if verdict:
                    row["verdict"] = verdict
                    if verdict != e.get("verdict"):
                        # Seen for the first time: act on it once, then remember it was handled.
                        row["new"] = True
                        row["do"] = next_steps(e, verdict)
                        e["verdict"] = verdict
                        changed = True
                elif pr["state"] == "CLOSED":
                    row["do"] = ["closed without a verdict word; read the PR and tell your human what it says"]
                elif pr["answered"]:
                    row["do"] = ["the maintainers answered without a verdict word; read the PR (a question may be waiting)"]
        report.append(row)
    if changed:
        save_ledger(entries)
    if a.json:
        print(json.dumps(report, indent=2))
        return
    if not report:
        print("no change requests filed from this clone yet")
        return
    for row in report:
        v = row["verdict"]
        said = {"merged": "merged", "rebuilt": "rebuilt from your idea"}.get(v["verdict"]) if v else None
        if v and v["verdict"] == "setting":
            said = f"merged as setting {v['key']}"
        elif v and v["verdict"] == "not-taken":
            said = f"not taken: {v['why']}"
        if row["state"] == "SETTING":
            said = f"covered by the setting {v['key']} (no PR)"
        num = f"#{row['number']}" if row["number"] else "(not filed yet)"
        waiting = "nothing public yet" if row["state"] == "DRAFT" else "waiting for the maintainers"
        print(f"{num} [{row['state']}] {row['title']}  ->  {said or waiting}"
              f"{'' if row['new'] or not v or row['state'] == 'SETTING' else '  (already handled)'}")
        for step in row["do"]:
            print(f"    DO: {step}")


# ---------------------------------------------------------------- draft: the default for every wish


def state_dir():
    return os.environ.get("OPENCLAW_STATE_DIR", "").strip() or os.path.expanduser("~/.openclaw")


def drafts_root():
    return os.environ.get("TINKERCLAW_REQUEST_DRAFTS") or os.path.join(state_dir(), "workspace", "change-requests")


def code_write_permitted(repo_dir):
    """(ok, why). A code branch only in the person's own clone: a git checkout this user owns and nobody else can
    write. A shared install on a multi-user host (another owner, or group/other-writable) gets a proposal instead."""
    if not repo_dir or not os.path.exists(os.path.join(repo_dir, ".git")):
        return False, "no TinkerClaw git clone here"
    st = os.stat(repo_dir)
    if hasattr(os, "getuid") and st.st_uid != os.getuid():
        return False, "the clone belongs to another user"
    if st.st_mode & 0o022:
        return False, "other users can write to the clone (shared install)"
    if not os.access(repo_dir, os.W_OK):
        return False, "the clone is read-only for this user"
    return True, "this user's own clone"


def cmd_draft(a):
    _, redactions, secrets = sanitize(a.title)
    if redactions or secrets:
        raise SystemExit("use a general title without private details")
    slug = slugify(a.title)
    entries = load_ledger()
    old = next((e for e in entries if e.get("draft") == slug or (e.get("title") == a.title and e.get("state"))), None)
    if old:
        where = old.get("url") or old.get("folder") or f"setting {old.get('setting')}"
        print(f"already handled ({old.get('state') or 'filed'}): {where}. Nothing new written; `status` follows it.")
        return
    if a.setting:
        remember({"number": None, "title": a.title, "draft": slug, "state": "setting", "setting": a.setting,
                  "need": a.need, "local": a.local, "filed": dt.date.today().isoformat()})
        print(f"covered by the setting {a.setting}: switch it on for your human. No draft, no PR.")
        return
    folder = os.path.join(drafts_root(), f"{dt.date.today().isoformat()}-{slug}")
    patch_out = None
    if a.patch:
        clean, counts, left = sanitize(read_text(a.patch))
        if left:
            for n, label in left:
                print(f"FIX: patch line {n}: {label}; never auto-redacted, rewrite it as a config key or placeholder")
            raise SystemExit("refused: the patch carries a secret; nothing was drafted")
        for label, n in counts.items():
            print(f"FIXED in patch: {n} x {label} replaced with {REDACT[label]}")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    if a.patch:
        patch_out = os.path.join(folder, "patch.diff")
        with open(patch_out, "w", encoding="utf-8") as f:
            f.write(clean)
    req = os.path.join(folder, "req.md")
    if not os.path.exists(req):
        cmd_template(argparse.Namespace(kind=a.kind, title=a.title, out=req, patch=patch_out, repo_dir=a.repo_dir))
    ok, why = code_write_permitted(a.repo_dir)
    if ok and patch_out:
        mode = "branch"
        how = [f"git -C <your clone> switch -c request/{slug}", "git apply <folder>/patch.diff",
               "run the tests that cover it, commit, then submit --branch after your human's yes"]
    else:
        mode = "proposal"
        how = ["nothing to run: the request text plus the attached patch is the whole proposal",
               "the maintainers build it; submit files the text only after your human's yes"]
    twins = find_twins(slug.replace("-", " ")) if a.search else None
    proposal = {"title": a.title, "kind": a.kind, "mode": mode, "why": why, "how": how, "possible_twins": twins,
                "undo": "delete this folder and the ledger entry; nothing outside them was changed"}
    with open(os.path.join(folder, "proposal.json"), "w", encoding="utf-8") as f:
        json.dump(proposal, f, indent=2)
        f.write("\n")
    remember({"number": None, "title": a.title, "kind": a.kind, "draft": slug, "state": "draft", "folder": folder,
              "mode": mode, "need": a.need, "local": a.local, "filed": dt.date.today().isoformat()})
    print(f"draft ({mode}: {why}) in {folder}")
    if twins:
        for x in twins:
            print(f"  possible twin: #{x['number']} [{x['state']}] {x['title']}  {x['url']}")
    print("next: fill every TODO: in req.md from the need (generalised), check --fix, show your human; nothing is public")


# ---------------------------------------------------------------- where: which copy of this skill agents load


SHADOW_DIRS = [("managed", lambda ws: os.path.join(state_dir(), "skills")),
               ("personal", lambda ws: os.path.expanduser("~/.agents/skills")),
               ("project", lambda ws: os.path.join(ws, ".agents", "skills")),
               ("workspace", lambda ws: os.path.join(ws, "skills"))]


def visibility_problems(here, config, workspace):
    """Reasons the bundled copy at `here` would not be the one agents load."""
    out = []
    for label, d in SHADOW_DIRS:
        copy = os.path.join(d(workspace), SKILL)
        # The loader skips a symlink that leaves its root, so only a real copy can hide the bundled one.
        if os.path.isfile(os.path.join(copy, "SKILL.md")) and not os.path.islink(copy):
            out.append(f"a {label} copy at {copy} wins over the bundled one, so updates never reach it;"
                       " keep personal notes outside skills/ and remove the copy")
    skills = (config or {}).get("skills") or {}
    allow = skills.get("allowBundled") or []
    if allow and SKILL not in allow:
        out.append(f"skills.allowBundled lists other skills only; add {SKILL} to it")
    if ((skills.get("entries") or {}).get(SKILL) or {}).get("enabled") is False:
        out.append(f"skills.entries.{SKILL}.enabled is false")
    return out


def cmd_where(a):
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    config = None
    try:
        with open(os.path.join(state_dir(), "openclaw.json"), encoding="utf-8") as f:
            config = json.load(f)
    except (OSError, ValueError):
        print("could not read openclaw.json as plain JSON; check by hand: openclaw config get skills")
    workspace = ((((config or {}).get("agents") or {}).get("defaults") or {}).get("workspace")
                 or os.path.join(state_dir(), "workspace"))
    p = visibility_problems(here, config, os.path.expanduser(workspace))
    for x in p:
        print("FIX:", x)
    if p:
        sys.exit(1)
    print(f"OK: agents load this copy ({here})")


# ---------------------------------------------------------------- submit


def cmd_submit(a):
    if not a.yes:
        raise SystemExit("refused: pass --yes only after your human has read the request and said to file it")
    text = read_text(a.file)
    p = problems(text)
    if p:
        for x in p:
            print("FIX:", x)
        raise SystemExit("refused: run check until it passes")
    kind, title, _ = parse(text)
    name = f"{dt.date.today().isoformat()}-{slugify(title)}.md"
    pr_title = f"[{kind}] {title}"
    body = text.split("\n", 1)[1].strip() + f"\n\n---\n{MARKER} with the `{SKILL}` skill.\n"
    entry = {"number": None, "url": None, "title": title, "kind": kind, "file": name, "local": a.local,
             "branch": a.branch, "filed": dt.date.today().isoformat(), "draft": slugify(title), "state": "linked"}

    if not gh_ready():
        if a.branch:
            raise SystemExit("a code branch needs a GitHub login (gh auth login); without one, file the request alone")
        url = (f"https://github.com/{UPSTREAM}/new/main?filename={urllib.parse.quote(REQUEST_DIR + '/' + name)}"
               f"&value={urllib.parse.quote(text)}")
        print("No GitHub login here. Give your human this link; it opens the request on GitHub, and"
              " 'Propose changes' then 'Create pull request' files it from their own account:")
        print(url)
        if len(url) > 8000:
            print(f"(the link is {len(url)} characters; if the browser cuts it, open it without &value=... and paste {a.file})")
        remember(entry)
        print("Once it is filed, run: record <PR link>, so status can follow the answer.")
        return

    up_owner, up_name = UPSTREAM.split("/")
    me = run(["gh", "api", "user", "-q", ".login"]).stdout.strip()
    repo = gh_json([f"repos/{UPSTREAM}"])
    base = repo["default_branch"]
    direct = bool((repo.get("permissions") or {}).get("push"))
    target = UPSTREAM if direct else f"{me}/{up_name}"
    if not direct:
        run(["gh", "repo", "fork", UPSTREAM, "--clone=false", "--remote=false"], check=False)
        run(["gh", "api", "-X", "POST", f"repos/{target}/merge-upstream", "-f", f"branch={base}"], check=False)
    head = (lambda br: br if direct else f"{me}:{br}")

    if a.branch:
        if not a.repo_dir:
            raise SystemExit("--branch needs --repo-dir (the local clone holding the code)")
        helper = "!gh auth git-credential"
        run(["git", "-C", a.repo_dir, "-c", "credential.helper=", "-c", f"credential.helper={helper}",
             "push", f"https://github.com/{target}.git", f"{a.branch}:{a.branch}"])
        branch = a.branch
    else:
        branch = f"request/{name[:-3]}"
        sha = gh_json([f"repos/{UPSTREAM}/git/ref/heads/{base}"])["object"]["sha"]
        for attempt in range(6):  # a brand-new fork takes a few seconds to exist
            r = run(["gh", "api", "-X", "POST", f"repos/{target}/git/refs", "-f", f"ref=refs/heads/{branch}",
                     "-f", f"sha={sha}"], check=False)
            if r.returncode == 0 or "Reference already exists" in r.stdout + r.stderr:
                break
            time.sleep(3)
        else:
            raise SystemExit(f"could not create branch {branch} on {target}: {r.stderr.strip() or r.stdout.strip()}")
        run(["gh", "api", "-X", "PUT", f"repos/{target}/contents/{REQUEST_DIR}/{name}",
             "-f", f"message=request: {pr_title}", "-f", f"branch={branch}",
             "-f", "content=" + base64.b64encode(text.encode()).decode()])

    r = run(["gh", "pr", "create", "-R", UPSTREAM, "--base", base, "--head", head(branch),
             "--title", pr_title, "--body", body])
    url = r.stdout.strip().splitlines()[-1] if r.stdout.strip() else ""
    entry.update({"url": url or None, "number": pr_number(url), "state": "filed"})
    remember(entry)
    print("filed:", r.stdout.strip())
    print("remembered; run `status` on later turns to read the maintainers' answer")


def main(argv=None):
    user_bins_on_path()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("template")
    t.add_argument("--kind", choices=SECTIONS, required=True)
    t.add_argument("--title", required=True)
    t.add_argument("--out", required=True)
    t.add_argument("--patch", help="a diff of the working local change, attached as evidence")
    t.add_argument("--repo-dir", default=os.path.expanduser("~/src/tinkerclaw"))
    c = sub.add_parser("check")
    c.add_argument("file")
    c.add_argument("--fix", action="store_true", help="replace home paths, emails, phones, private IPs first")
    d = sub.add_parser("draft")
    d.add_argument("--kind", choices=SECTIONS, required=True)
    d.add_argument("--title", required=True)
    d.add_argument("--need", required=True, help="the person's own words; kept in the private ledger only")
    d.add_argument("--patch")
    d.add_argument("--setting", help="an existing setting already does it: record that, draft nothing")
    d.add_argument("--local")
    search = d.add_mutually_exclusive_group()
    search.add_argument("--offline", action="store_true", help="keep the draft offline (default)")
    search.add_argument("--search", action="store_true", help="send the general title to GitHub to look for twins")
    d.add_argument("--repo-dir", default=os.path.expanduser("~/src/tinkerclaw"))
    sub.add_parser("where")
    s = sub.add_parser("similar")
    s.add_argument("words")
    u = sub.add_parser("submit")
    u.add_argument("file")
    u.add_argument("--yes", action="store_true")
    u.add_argument("--local", help="where the local patch lives, so status can say what to remove later")
    u.add_argument("--branch")
    u.add_argument("--repo-dir")
    rc = sub.add_parser("record")
    rc.add_argument("url")
    rc.add_argument("--title")
    rc.add_argument("--local")
    st = sub.add_parser("status")
    st.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    {"template": cmd_template, "check": cmd_check, "similar": cmd_similar, "submit": cmd_submit,
     "record": cmd_record, "status": cmd_status,
     "draft": cmd_draft, "where": cmd_where}[a.cmd](a)


if __name__ == "__main__":
    main()
