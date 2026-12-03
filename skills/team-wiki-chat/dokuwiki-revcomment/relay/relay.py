#!/usr/bin/env python3
"""Revision comments relay: hand each wiki Apply press to the agent, in the team's shared chat.

The wiki writes one JSON file per Apply press into data/tmp/revcomment-queue/. This relay runs on the same
server as the agent's user (systemd user unit wiki-revcomment-relay), finds each note's place in the page source,
and sends one message into the chat with the gateway's chat.send: the same lane as a typed prompt, so the
turn shows in that chat. A press is marked done only after the gateway took it; a failure retries.
"""
import html
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

WIKI = Path(os.environ.get("REVC_WIKI", "/var/www/dokuwiki"))
QUEUE = WIKI / "data/tmp/revcomment-queue"
# The chat each press lands in: the shared Main (DOOR_SHARED_MAIN) or any chat's session key.
SESSION = os.environ.get("REVC_SESSION", "agent:main:main")
NODE = os.environ.get("REVC_NODE", "node")
CLI = os.environ.get("REVC_CLI", str(Path.home() / "src/tinkerclaw/openclaw.mjs"))
STATE = Path.home() / ".local/state/wiki-revcomment"
DONE = STATE / "done.txt"
LOG = STATE / "relay.log"
POLL = 3
RETRY = 30


def log(msg):
    STATE.mkdir(parents=True, exist_ok=True)
    with LOG.open("a") as f:
        f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}\n")


def norm(s):
    return re.sub(r"\s+", " ", s).strip()


def plain(line):
    """Wiki markup or HTML reduced to roughly what a reader sees, to compare with a quote."""
    s = re.sub(r"<[^>]+>", " ", line)
    s = html.unescape(s)
    s = re.sub(r"\[\[[^|\]]*\|([^\]]*)\]\]", r"\1", s)
    s = re.sub(r"\[\[([^\]]*)\]\]", r"\1", s)
    s = re.sub(r"\*\*|//|__|''|%%|\^|\|", " ", s)
    s = re.sub(r"=+", " ", s)
    return norm(s)


def words(s):
    return [w for w in re.findall(r"\w+", s.lower()) if len(w) > 2]


def locate(lines, quote):
    """Line numbers (1-based) where the quote sits: exact first, else the lines sharing most of its words."""
    q = norm(quote).lower()
    hits = [i + 1 for i, l in enumerate(lines) if q and q in plain(l).lower()]
    if hits:
        return hits, "exact"
    qw = set(words(quote))
    if not qw:
        return [], "none"
    scored = sorted(((len(qw & set(words(plain(l)))) / len(qw), i + 1) for i, l in enumerate(lines)), reverse=True)
    best = [n for score, n in scored[:2] if score >= 0.5]
    return best, ("partial" if best else "none")


def prep(job):
    src = Path(job["source"])
    try:
        text = src.read_text(encoding="utf-8")
    except OSError as e:
        return f"SOURCE not readable: {src} ({e})"
    out = [f"Page source: {src}"]
    targets = [(src, text.splitlines())]
    for n, c in enumerate(job["comments"], 1):
        out.append("")
        out.append(f"Note {n} (id {c['id']}, by {c.get('user', '?')}, section: {c.get('section') or '-'})")
        out.append(f"  Marked text: \"{c['quote']}\"" + (f" (occurrence {c['occ'] + 1})" if c.get("occ") else ""))
        out.append(f"  Around it: \"…{c.get('before', '')}«{c['quote'][:60]}»{c.get('after', '')}…\"")
        out.append(f"  Note: {c['note']}")
        found = False
        for path, lines in targets:
            if c.get("image"):
                hits = [i + 1 for i, l in enumerate(lines) if c["image"] in l or c["image"].split(":")[-1] in l]
                how = "image"
            else:
                hits, how = locate(lines, c["quote"])
            for h in hits[:3]:
                found = True
                out.append(f"  {path.name}:{h} ({how}): {lines[h - 1][:300]}")
        if not found:
            out.append("  SOURCE not found: the marked text is not in the page source; look for it by its section.")
    return "\n".join(out)


def message(job):
    page = job["page"]
    cli = f"sudo -u www-data php {WIKI}/bin/plugin.php revcomment"
    return (
        f"[wiki] Apply comments pressed on the wiki page \"{job['title']}\" ({page}, {job['url']}) by "
        f"{job.get('pressedBy', '?')} at {job['pressedAt'][11:16]}. {len(job['comments'])} note(s) for revision or "
        f"improvement; each is listed below with the text it marks and where that text sits in the source.\n\n"
        f"What to do:\n"
        f"1. Apply every note to the page. Keep the page's own style and markup; change only what the notes ask.\n"
        f"2. Write the full new text to a file under /tmp and save it through the wiki, so the page history keeps "
        f"the change: `{cli} save {page} <file> \"<short summary>\"`.\n"
        f"3. Clear the notes you applied: `{cli} resolve {page} <ids>` (or `sent` for all of this batch). "
        f"Leave a note you could not apply, and say why.\n"
        f"4. Answer here in a few lines: what you changed per note, and anything left open. Ask before applying a "
        f"note that would delete a section or change credentials.\n\n"
        f"{prep(job)}"
    )


def send(job):
    params = {"sessionKey": SESSION, "message": message(job), "idempotencyKey": f"wiki-revcomment-{job['batch']}"}
    r = subprocess.run([NODE, CLI, "gateway", "call", "chat.send", "--timeout", "60000", "--params", json.dumps(params)],
                       capture_output=True, text=True, timeout=120, cwd="/tmp")
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip()[-400:])


def done_set():
    try:
        return set(DONE.read_text().split())
    except OSError:
        return set()


def main():
    log(f"relay up: queue {QUEUE}, chat {SESSION}")
    wait_until = {}
    while True:
        done = done_set()
        for f in sorted(QUEUE.glob("*.json")) if QUEUE.is_dir() else []:
            if f.name in done or time.time() < wait_until.get(f.name, 0):
                continue
            try:
                job = json.loads(f.read_text(encoding="utf-8"))
                send(job)
            except Exception as e:  # noqa: BLE001 - a failed press waits and retries, never drops
                wait_until[f.name] = time.time() + RETRY
                log(f"send failed for {f.name}: {e}")
                continue
            with DONE.open("a") as d:
                d.write(f.name + "\n")
            log(f"sent {f.name}: {job['page']}, {len(job['comments'])} note(s) -> {SESSION}")
        time.sleep(POLL)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--prep":
        print(message(json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))))
    else:
        main()
