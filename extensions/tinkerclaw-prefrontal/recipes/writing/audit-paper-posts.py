#!/usr/bin/env python3
"""
audit-paper-posts — detect NEW papers (no post) and STALE posts (paper revised
past the version the post serves) for the thetinkerzone.com "Building Jarvis"
series.

Read-only. Prints four buckets: current / stale / new / orphan, plus the
folders it cannot compare (no versioned paper file) and the follow-up recipe
to run for each actionable item. No writes, no publishing.

Usage:  python3 audit-paper-posts.py
Env:    reads WP_USER + WP_APP_PASSWORD from skills/wordpress-ultimate/.env
        (WP_USER / WP_APP_PASSWORD in the environment override the file)
"""
import os, re, json, glob, subprocess, sys

PAPERS = os.path.expanduser("~/Documents/AI_reports/Papers")
ENV = os.path.expanduser("~/.openclaw/workspace/skills/wordpress-ultimate/.env")
WP = "https://thetinkerzone.com"
CAT = 29  # Building Jarvis
PER_PAGE = 100  # the most WordPress gives in one answer

# Codename (in the paper filename) -> published-title stem (in the post's PDF
# name) for the cases where they diverge. Substring matching handles the rest
# (e.g. "myelin" ⊂ "myelin-budget-prompting"); only true renames need an entry.
ALIASES = {"cortex": "identity-persistence"}

# md files that are NOT the paper itself
SKIP_MD = re.compile(r"(improvement|review|critique|references|sota-expansion|diagram-suggestions|notes)", re.I)
# More supporting files, told from a paper only when their name carries no version
SKIP_UNVERSIONED = re.compile(r"(synthesis|brief|revision|plan\b|^gemini-|^readme)", re.I)

# Where a manuscript states its own version: a "Version 6.0" line or footer cell, or "v6.0" in its title.
# A version named inside a sentence belongs to something else.
STATED = re.compile(r"(?:^|\|)\W*version[^\w\n]{0,6}v?(\d{1,2}(?:\.\d+)*)\b"
                    r"|^(?:#\s|title:).*\bv(\d{1,2}(?:\.\d+)+)\b", re.I | re.M)


def ver_tuple(v):
    return tuple(int(x) for x in v.split("."))


def parse_version(stem):
    m = re.search(r"-v(\d+(?:\.\d+)*)$", stem)
    return m.group(1) if m else None


def stated_version(path):
    """The version in a manuscript's header, else in its footer, for a file whose name has none."""
    with open(path, encoding="utf-8", errors="replace") as f:
        lines = f.read().splitlines()
    for part in (lines[:40], lines[-15:]):
        m = STATED.search("\n".join(part))
        if m:
            return m.group(1) or m.group(2)
    return None


def topic_of(stem):
    s = re.sub(r"\.(md|pdf)$", "", stem)
    s = re.sub(r"^\d{4}-\d{2}-\d{2}-", "", s)        # drop date prefix
    s = re.sub(r"-v\d+(?:\.\d+)*$", "", s)           # drop version suffix
    return s


def folder_latest(folder):
    """Highest-versioned paper .md in a folder -> (all its papers' topics, version_str, filename)."""
    best, topics = None, []
    for p in glob.glob(os.path.join(folder, "*.md")):
        base = os.path.basename(p)
        if SKIP_MD.search(base):
            continue
        stem = re.sub(r"\.md$", "", base)
        # The current manuscript is often the undated <topic>.md, whose version is only inside it
        v = parse_version(stem) or (None if SKIP_UNVERSIONED.search(base) else stated_version(p))
        if not v:
            continue
        topics.append(topic_of(base))
        if best is None or ver_tuple(v) > ver_tuple(best[1]):
            best = (topics, v, base)
    return best


def has_pdf(folder, version):
    return bool(glob.glob(os.path.join(folder, f"*-v{version}.pdf"))) or \
           bool(glob.glob(os.path.join(folder, f"*{version}.pdf")))


def topics_match(folder_topic, post_topic):
    if folder_topic == post_topic:
        return True
    if ALIASES.get(folder_topic) == post_topic:
        return True
    return folder_topic in post_topic or post_topic in folder_topic


def get_posts():
    creds = {}
    with open(ENV) as f:
        for line in f:
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                creds[k.strip()] = v.strip()
    user = os.environ.get("WP_USER") or creds.get("WP_USER") or "admin"
    pw = os.environ.get("WP_APP_PASSWORD") or creds.get("WP_APP_PASSWORD", "")
    posts, page = [], 1
    while True:
        url = (f"{WP}/wp-json/wp/v2/posts?categories={CAT}&per_page={PER_PAGE}&page={page}"
               "&status=publish,draft&context=edit&_fields=id,status,slug,content,modified")
        out = subprocess.run(
            ["curl", "-s", "-u", f"{user}:{pw}", url],
            capture_output=True, text=True).stdout
        batch = json.loads(out)
        if isinstance(batch, dict):  # an error, or the page after the last full one
            if batch.get("code") == "rest_post_invalid_page_number":
                break
            sys.exit(f"WordPress refused the list of posts: {batch.get('message') or batch}")
        posts += batch
        if len(batch) < PER_PAGE:
            break
        page += 1
    res = []
    for p in posts:
        c = p["content"].get("raw") or p["content"].get("rendered", "")
        pdfs = re.findall(r"/uploads/20\d\d/\d\d/([0-9A-Za-z._-]+\.pdf)", c)
        for pdf in set(pdfs):
            stem = re.sub(r"\.pdf$", "", pdf)
            res.append({
                "id": p["id"], "status": p["status"], "slug": p["slug"],
                "pdf": pdf, "topic": topic_of(pdf), "version": parse_version(stem),
            })
    return res


def main():
    folders = sorted(d for d in glob.glob(os.path.join(PAPERS, "J*"))
                     if os.path.isdir(d))
    papers, unversioned = [], []
    for fp in folders:
        latest = folder_latest(fp)
        if not latest:
            unversioned.append(os.path.basename(fp))
        else:
            t, v, fn = latest
            papers.append({"folder": os.path.basename(fp), "path": fp,
                           "topics": t, "version": v, "file": fn,
                           "pdf_built": has_pdf(fp, v)})
    posts = get_posts()

    current, stale, new = [], [], []
    matched_posts = set()
    for pap in papers:
        # A post can link several PDFs of one paper: compare with the newest one it serves.
        served = [p for p in posts if any(topics_match(t, p["topic"]) for t in pap["topics"])]
        if not served:
            new.append(pap)
            continue
        post = max(served, key=lambda p: ver_tuple(p["version"]) if p["version"] else ())
        matched_posts.update(p["id"] for p in served)
        pv = post["version"] and ver_tuple(post["version"])
        fv = ver_tuple(pap["version"])
        if not pv or fv > pv:
            stale.append({**pap, "post": post})
        else:
            current.append({**pap, "post": post})
    orphan = [p for p in posts if p["id"] not in matched_posts]

    def line(p):
        return f"  {p['folder']:<30} latest v{p['version']:<8} ({p['file']})"

    print("=" * 78)
    print(f"PAPER↔POST STALENESS AUDIT — {len(papers)} papers, {len(posts)} posts")
    print("=" * 78)
    print(f"\n✅ CURRENT ({len(current)}) — post serves the latest paper version")
    for p in sorted(current, key=lambda x: x["folder"]):
        print(line(p) + f"  → post {p['post']['id']} v{p['post']['version']}")
    print(f"\n⚠️  STALE ({len(stale)}) — paper revised past the post's version")
    for p in stale:
        pdf = "PDF built" if p["pdf_built"] else "NO PDF for latest — recompile first"
        serves = f"v{p['post']['version']}" if p["post"]["version"] else f"a PDF without a version ({p['post']['pdf']})"
        print(line(p) + f"\n      post {p['post']['id']} serves {serves}"
              f"  ·  {pdf}")
    print(f"\n🆕 NEW ({len(new)}) — paper folder with no post")
    for p in sorted(new, key=lambda x: x["folder"]):
        rdy = "ready (PDF built)" if p["pdf_built"] else "NOT ready (no PDF — seed)"
        print(line(p) + f"  → {rdy}")
    if unversioned:
        print(f"\n❔ NO VERSION ({len(unversioned)}) — no paper file named -vX.Y, so not compared")
        for name in unversioned:
            print(f"  {name}")
    if orphan:
        print(f"\n❓ ORPHAN ({len(orphan)}) — post with no matching paper folder")
        for p in orphan:
            print(f"  post {p['id']} [{p['status']}] {p['slug']}  (pdf {p['pdf']})")

    print("\n" + "-" * 78)
    print("NEXT ACTIONS")
    print("-" * 78)
    if stale:
        print("STALE → recompile if needed (revise-publish-batch / compile-paper),")
        print("        re-SFTP the new PDF, then refresh the post body + featured image.")
    ready_new = [p["folder"] for p in new if p["pdf_built"]]
    if ready_new:
        print("NEW (ready) → publish-paper-summary.workflow.js with")
        print(f"        args.folders = {json.dumps(ready_new)}  (creates DRAFTS for review).")
    seed_new = [p["folder"] for p in new if not p["pdf_built"]]
    if seed_new:
        print(f"NEW (seed) → hold; no PDF yet: {', '.join(seed_new)}")
    if not (stale or ready_new):
        print("Nothing actionable — all posts current, no new ready papers.")


if __name__ == "__main__":
    main()
