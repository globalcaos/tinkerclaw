#!/usr/bin/env python3
"""Is a public name free? Read-only lookups, one call: name-check.py "Name One" "Name Two" ...

Checks per name: domains .com/.world/.games (RDAP: 404 = free; no whois binary needed),
US trade mark register (tmsearch.uspto.gov JSON, with a control word so 0 means 0),
Steam, Open Library, itch.io, YouTube handle (404 = free), Bluesky handle (400 = free).
NOT reachable by script (2026-12-08): EU TMview and WIPO (browser challenge), Royal Road (403),
Google Books (429), Instagram/TikTok/X (sign-up only). Say so in the answer.
Privacy: this puts the names into outside services; run it only on the owner's word.
"""
import json, re, sys, time, urllib.parse, urllib.request

UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9"}


def get(url, data=None, headers=None):
    h = dict(UA); h.update(headers or {})
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=h), timeout=25) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, ""
    except Exception as e:
        return 0, str(e)[:80]


def rdap(dom):
    s, b = get("https://rdap.org/domain/" + dom, headers={"Accept": "application/rdap+json"})
    if s == 404:
        return "FREE"
    if s == 200:
        m = re.search(r'"registration"\s*,\s*"eventDate"\s*:\s*"([^"]+)"', b)
        return "taken " + (m.group(1)[:10] if m else "")
    return "status %s" % s


def uspto(name):
    body = json.dumps({"query": {"bool": {"must": [{"match_phrase": {"WM": name}}]}}, "size": 10,
                       "_source": ["wordmark", "alive", "internationalClass"]}).encode()
    s, b = get("https://tmsearch.uspto.gov/prod-stage-v1-0-0/tmsearch", data=body,
               headers={"Content-Type": "application/json", "Origin": "https://tmsearch.uspto.gov",
                        "Referer": "https://tmsearch.uspto.gov/search/search-information"})
    try:
        h = json.loads(b)["hits"]
        return h.get("totalValue"), [(x["source"].get("wordmark"), "live" if x["source"].get("alive") else "dead",
                                      x["source"].get("internationalClass")) for x in h["hits"]]
    except Exception:
        return None, "no answer (%s)" % s


ctl, _ = uspto("soul")
print("USPTO control 'soul': %s marks%s" % (ctl, "" if ctl else "  <- SERVICE BROKEN, US results below mean nothing"))
for name in sys.argv[1:]:
    slug = re.sub(r"[^a-z0-9]", "", name.lower())
    print("=== %s" % name)
    print("  domains: " + "; ".join("%s.%s %s" % (slug, t, rdap("%s.%s" % (slug, t))) for t in ("com", "world", "games")))
    n, rows = uspto(name)
    print("  US trade marks: %s %s" % (n, rows))
    s, b = get("https://store.steampowered.com/api/storesearch/?cc=us&l=en&term=" + urllib.parse.quote(name))
    try:
        print("  Steam: " + "; ".join(i["name"] for i in json.loads(b)["items"][:6]) or "none")
    except Exception:
        print("  Steam: no answer (%s)" % s)
    s, b = get("https://openlibrary.org/search.json?limit=6&fields=title,author_name,first_publish_year&title=" + urllib.parse.quote('"%s"' % name))
    try:
        d = json.loads(b)["docs"]
        print("  books: " + ("; ".join("%s (%s, %s)" % (x.get("title"), (x.get("author_name") or ["?"])[0], x.get("first_publish_year")) for x in d) or "none"))
    except Exception:
        print("  books: no answer (%s)" % s)
    s, b = get("https://itch.io/search?q=" + urllib.parse.quote(name))
    print("  itch.io: " + "; ".join(re.findall(r'class="title game_link"[^>]*>([^<]+)<', b)[:6]))
    s, _ = get("https://www.youtube.com/@" + slug)
    print("  YouTube @%s: %s" % (slug, "FREE" if s == 404 else "taken" if s == 200 else s))
    s, _ = get("https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=%s.bsky.social" % slug)
    print("  Bluesky %s: %s" % (slug, "taken" if s == 200 else "FREE" if s == 400 else s))
    sys.stdout.flush(); time.sleep(1)
print("Not read by script: EU TMview, WIPO, Royal Road, Google Books, Instagram/TikTok/X handles.")
