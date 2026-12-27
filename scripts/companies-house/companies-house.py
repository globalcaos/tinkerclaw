#!/usr/bin/env python3
"""UK Companies House officer lookup in ONE call (public HTML, no API key).

Usage: python3 -I companies-house.py "Jane Example Smith" [--all]
Prints every officer whose name contains all query words (or every hit with --all),
their appointments, and each company's status, dates, SIC code and registered office.
Why: one person check took 5 web fetches by hand (search -> officer -> 2 appointment
pages -> 2 company pages); this collapses them into one call.
"""
import re, sys, html, urllib.request, urllib.parse
BASE = "https://find-and-update.company-information.service.gov.uk"

def get(path):
    req = urllib.request.Request(BASE + path, headers={"User-Agent": "Mozilla/5.0"})
    return urllib.request.urlopen(req, timeout=30).read().decode("utf-8", "replace")

def text(s):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", s))).strip()

def field(page, label):
    m = re.search(r">\s*" + re.escape(label) + r"\s*</d[td]>\s*<d[dt][^>]*>(.*?)</d[dt]>", page, re.S)
    return text(m.group(1)) if m else ""

def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args: sys.exit(__doc__)
    q = args[0]; words = [w.lower() for w in re.split(r"[\s-]+", q) if w]
    page = get("/search/officers?q=" + urllib.parse.quote(q))
    hits = re.findall(r'<a[^>]+href="(/officers/[^"/]+/appointments)"[^>]*>(.*?)</a>', page, re.S)
    for href, name in hits:
        name = text(name)
        if "--all" not in sys.argv and not all(w in name.lower() for w in words): continue
        ap = get(href)
        print(f"OFFICER {name}  {BASE}{href}")
        dob = re.search(r'id="officer-date-of-birth-value">(.*?)<', ap)
        if dob: print("  born:", text(dob.group(1)))
        for num in dict.fromkeys(re.findall(r'href="/company/([A-Z0-9]{8})"', ap)):
            c = get("/company/" + num)
            cname = text(re.search(r"<h1[^>]*>(.*?)</h1>", c, re.S).group(1))
            role = re.search(rf'/company/{num}".*?Role\s*</dt>\s*<dd[^>]*>(.*?)</dd>', ap, re.S)
            appt = re.search(rf'/company/{num}".*?Appointed on\s*</dt>\s*<dd[^>]*>(.*?)</dd>', ap, re.S)
            sic = re.findall(r'id="sic\d+">(.*?)<', c, re.S)
            print(f"  {num} {cname} | role {text(role.group(1)) if role else '?'} from {text(appt.group(1)) if appt else '?'}")
            print(f"    status {field(c,'Company status')} | incorporated {field(c,'Incorporated on')} | dissolved {field(c,'Dissolved on')}")
            print(f"    SIC {'; '.join(text(s) for s in sic)} | office {field(c,'Registered office address')}")

if __name__ == "__main__":
    main()
