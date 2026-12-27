#!/usr/bin/env python3
"""arxiv-check.py: check every arXiv ID in a draft against arXiv's own record, in one call.

FOR: a paper, review or post that cites arXiv papers. Before it leaves the chat, every ID must
resolve to the paper the text says it is, and every number quoted from a paper must be found in
that paper's own text. Made 2026-12-15, after one design review spent 9 web searches, 6 page
fetches (3 of them lost to a redirect) and several hand-built API calls on this.

  python3 -I arxiv-check.py DRAFT.md                     census of every ID the draft cites
  python3 -I arxiv-check.py 2103.08808 1712.06317        bare IDs
  python3 -I arxiv-check.py DRAFT.md --find 2103.08808:66.7 --find "2411.11922:Kalman filter"
  python3 -I arxiv-check.py --abstract 2210.07681
  --max N    hits printed per --find (default 4)        --width N   characters around a hit (default 150)

Census line: verdict, ID, date first posted, first author (+ how many more), title.
  ok       the draft line that cites the ID names the first author's surname or the title's first words
  CHECK    it names neither: this is what a wrong ID looks like, read the line printed under it
  MISSING  arXiv has no paper with this ID
--find reads the paper's HTML text from ar5iv.labs.arxiv.org (ar5iv.org only redirects there) and
prints each hit with its surroundings. NOT FOUND and NO TEXT (the paper has no ar5iv conversion:
read the PDF) both fail the run. A phrase is matched on this machine, after the page is fetched.

Exit 0: no MISSING and no failed --find. Exit 1 otherwise. A CHECK does not fail the run: read it.
Outside requests carry the arXiv IDs and nothing else. Page text is cached in $TMPDIR/arxiv-check-cache.
"""
import html
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

UA = {"User-Agent": "arxiv-check/1.0 (python-urllib)"}
ATOM = "{http://www.w3.org/2005/Atom}"
ID_IN_TEXT = re.compile(r"(?:arxiv\s*:\s*|arxiv\.org/(?:abs|pdf|html)/)(\d{4}\.\d{4,5})", re.I)
BARE = re.compile(r"^(\d{4}\.\d{4,5})(v\d+)?$")


def get(url, timeout=60):
    last = None
    for attempt in range(2):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.geturl(), r.read()
        except (urllib.error.URLError, OSError) as e:
            last = e
            time.sleep(5)
    raise last


def norm(s):
    s = unicodedata.normalize("NFKD", s)
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()


def records(ids):
    out = {}
    for i in range(0, len(ids), 40):
        chunk = ids[i:i + 40]
        if i:
            time.sleep(3)  # arXiv asks for 3 s between API calls
        _, body = get("https://export.arxiv.org/api/query?max_results=%d&id_list=%s" % (len(chunk), ",".join(chunk)))
        for e in ET.fromstring(body).iter(ATOM + "entry"):
            m = re.search(r"abs/(\d{4}\.\d{4,5})", e.findtext(ATOM + "id") or "")
            title = " ".join((e.findtext(ATOM + "title") or "").split())
            if not m or not title or title == "Error":
                continue
            out[m.group(1)] = {
                "title": title,
                "date": (e.findtext(ATOM + "published") or "")[:10],
                "authors": [" ".join((a.findtext(ATOM + "name") or "").split()) for a in e.iter(ATOM + "author")],
                "abstract": " ".join((e.findtext(ATOM + "summary") or "").split()),
            }
    return out


def paper_text(aid):
    cache = os.path.join(os.environ.get("TMPDIR") or "/tmp", "arxiv-check-cache")
    os.makedirs(cache, mode=0o700, exist_ok=True)
    f = os.path.join(cache, aid + ".txt")
    if os.path.exists(f) and os.path.getsize(f) > 2000:
        with open(f, encoding="utf-8") as fh:
            return fh.read()
    try:
        final, body = get("https://ar5iv.labs.arxiv.org/html/" + aid, timeout=120)
    except (urllib.error.URLError, OSError):
        return None
    if "ar5iv" not in final:  # no conversion: ar5iv sends the reader back to arxiv.org/abs
        return None
    t = body.decode("utf-8", "replace")
    t = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", t)
    t = re.sub(r"(?is)<annotation\b.*?</annotation>", " ", t)  # the TeX copy of each formula
    t = html.unescape(re.sub(r"(?s)<[^>]+>", " ", t))
    t = " ".join(t.split())
    if len(t) < 2000:
        return None
    with open(f, "w", encoding="utf-8") as fh:
        fh.write(t)
    return t


def main(argv):
    finds, abstracts, files, ids = [], [], [], []
    limit, width = 4, 150
    it = iter(argv)
    for a in it:
        if a == "--find":
            v = next(it, "")
            aid, _, phrase = v.partition(":")
            if not BARE.match(aid) or not phrase:
                sys.exit("--find wants ID:phrase, got: " + v)
            finds.append((BARE.match(aid).group(1), phrase))
        elif a == "--abstract":
            v = next(it, "")
            if not BARE.match(v):
                sys.exit("--abstract wants an arXiv ID, got: " + v)
            abstracts.append(BARE.match(v).group(1))
        elif a == "--max":
            limit = int(next(it))
        elif a == "--width":
            width = int(next(it))
        elif a in ("-h", "--help"):
            print(__doc__)
            return 0
        elif BARE.match(a):
            ids.append(BARE.match(a).group(1))
        elif os.path.isfile(a):
            files.append(a)
        else:
            sys.exit("not a file and not an arXiv ID: " + a)

    cites = {}
    for f in files:
        with open(f, encoding="utf-8", errors="replace") as fh:
            for n, line in enumerate(fh, 1):
                for aid in ID_IN_TEXT.findall(line):
                    cites.setdefault(aid, []).append((f, n, line.strip()))
    want = list(dict.fromkeys(ids + list(cites) + [f[0] for f in finds] + abstracts))
    if not want:
        sys.exit("no arXiv ID found (in a file an ID must look like arXiv:2103.08808 or arxiv.org/abs/2103.08808)")

    rec = records(want)
    n_ok = n_check = n_missing = 0
    for aid in want:
        r = rec.get(aid)
        if not r:
            n_missing += 1
            print("MISSING  %s  arXiv has no paper with this ID" % aid)
            for f, n, _ in cites.get(aid, []):
                print("           cited at %s:%d" % (os.path.basename(f), n))
            continue
        au = r["authors"]
        first = au[0] if au else ""
        who = (first or "?") + (" +%d" % (len(au) - 1) if len(au) > 1 else "")
        verdict = "       "
        if aid in cites:
            sur = norm(first).split()[-1] if norm(first) else ""
            head = " ".join(norm(r["title"]).split()[:3])
            named = [c for c in cites[aid]
                     if (sur and re.search(r"\b%s\b" % re.escape(sur), norm(c[2]))) or (head and head in norm(c[2]))]
            if named:
                verdict, n_ok = "ok     ", n_ok + 1
            else:
                verdict, n_check = "CHECK  ", n_check + 1
        print("%s%s  %s  %s  |  %s" % (verdict, aid, r["date"], who, r["title"]))
        if verdict.startswith("CHECK"):
            for f, n, line in cites[aid][:2]:
                print("           %s:%d  %s" % (os.path.basename(f), n, line[:170]))

    for aid in abstracts:
        if aid in rec:
            print("\nABSTRACT %s  %s\n  %s" % (aid, rec[aid]["title"], rec[aid]["abstract"]))

    failed = 0
    for aid, phrase in finds:
        t = paper_text(aid)
        if t is None:
            failed += 1
            print("\nNO TEXT  %s  no ar5iv conversion (or the fetch failed): read the PDF for \"%s\"" % (aid, phrase))
            continue
        hits = []
        for m in re.finditer(re.escape(" ".join(phrase.split())), t, re.I):
            hits.append("…" + t[max(0, m.start() - width):min(len(t), m.end() + width)] + "…")
            if len(hits) >= limit:
                break
        if not hits:
            failed += 1
            print("\nNOT FOUND  %s  \"%s\" is not in the paper's text" % (aid, phrase))
            continue
        print("\nFOUND  %s  \"%s\"  (first %d)" % (aid, phrase, len(hits)))
        for h in hits:
            print("  " + h)

    print("\n%d IDs: %d ok, %d CHECK, %d MISSING, %d not cited in a file | finds: %d found, %d failed"
          % (len(want), n_ok, n_check, n_missing, len(want) - n_ok - n_check - n_missing, len(finds) - failed, failed))
    return 1 if (n_missing or failed) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
