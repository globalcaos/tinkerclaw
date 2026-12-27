#!/usr/bin/env python3
"""meetup-scout: find in-person events worth going to, ranked against your goals.

Sources (anonymous, no key, no login):
  - Luma   api.lu.ma/discover/get-paginated-events  (place feed + keyword query)
  - Meetup www.meetup.com/find/ (the __APOLLO_STATE__ embedded in the page)

Usage:
  python3 -I meetup_scout.py --profile ../profiles/bay-area.json [--from 2026-10-22 --to 2026-11-10]
         [--json out.json] [--top 30] [--online]
Stdlib only, so it runs on the Pi without pip.
"""
import argparse, datetime as dt, json, math, re, sys, time, urllib.parse, urllib.request
from zoneinfo import ZoneInfo

UA = "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/155 Safari/537.36"
STAGE_WORDS = ["demo night", "demo day", "demos", "show and tell", "show & tell", "show-and-tell",
               "lightning talk", "lightning talks", "open mic", "show your", "show you", "pitch night",
               "call for speakers", "present your", "hack night", "tinkerers"]


def get(url, tries=3):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US"})
            with urllib.request.urlopen(req, timeout=25) as r:
                return r.read().decode("utf-8", "replace")
        except Exception as e:  # network blips are common on long scans
            if i == tries - 1:
                print(f"[warn] {url[:90]} -> {e}", file=sys.stderr)
                return None
            time.sleep(1.5 * (i + 1))


def km(a, b):
    if not a or not b:
        return None
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return round(12742 * math.asin(math.sqrt(h)), 1)


def luma(place_id, query, until):
    out, cursor = [], None
    for _ in range(10):  # 10 pages x 50 is far beyond any keyword's window
        q = {"discover_place_api_id": place_id, "pagination_limit": 50}
        if query:
            q["query"] = query
        if cursor:
            q["pagination_cursor"] = cursor
        txt = get("https://api.lu.ma/discover/get-paginated-events?" + urllib.parse.urlencode(q))
        if not txt:
            break
        d = json.loads(txt)
        for e in d.get("entries", []):
            ev, cal = e["event"], e.get("calendar") or {}
            geo = ev.get("geo_address_info") or {}
            c = ev.get("coordinate") or {}
            out.append({
                "source": "luma", "id": ev["api_id"], "title": ev["name"],
                "start": ev["start_at"], "tz": ev.get("timezone"),
                "url": "https://luma.com/" + ev["url"],
                "host": cal.get("name") or "", "text": cal.get("description_short") or "",
                "city": geo.get("city") or "", "area": geo.get("sublocality") or "",
                "coord": (c["latitude"], c["longitude"]) if c else None,
                "online": ev.get("location_type") != "offline",
                "waitlist": ev.get("waitlist_status") == "active",
                "guests": e.get("guest_count"),
            })
        last = d["entries"][-1]["event"]["start_at"] if d.get("entries") else None
        if not d.get("has_more") or (last and last > until):
            break
        cursor = d.get("next_cursor")
    return out


def meetup(location, keyword):
    url = "https://www.meetup.com/find/?" + urllib.parse.urlencode(
        {"keywords": keyword, "location": location, "source": "EVENTS", "eventType": "inPerson"})
    h = get(url)
    m = h and re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', h, re.S)
    if not m:
        return []
    ap = json.loads(m.group(1))["props"]["pageProps"].get("__APOLLO_STATE__", {})
    out = []
    for k, v in ap.items():
        if not k.startswith("Event:") or not v.get("title") or not v.get("eventUrl"):
            continue
        g = v.get("group") or {}
        g = ap.get(g.get("__ref"), g)
        venue = v.get("venue") or {}
        start = dt.datetime.fromisoformat(v["dateTime"]).astimezone(dt.timezone.utc)
        out.append({
            "source": "meetup", "id": v["id"], "title": v["title"].strip(),
            "start": start.strftime("%Y-%m-%dT%H:%M:%S.000Z"), "tz": None,  # profile base tz applies
            "url": v["eventUrl"], "host": g.get("name") or g.get("urlname") or "",
            "text": (v.get("description") or "")[:1500],
            "city": venue.get("city") or "", "area": venue.get("name") or "", "coord": None,
            "online": v.get("eventType") == "ONLINE" or venue.get("name") == "Online event",
            "waitlist": False, "guests": ((v.get("rsvps") or {}).get("totalCount")),
        })
    return out


def luma_host(slug):
    """luma.com/<slug> -> that event, then every future event on its host calendar."""
    d = json.loads(get("https://api.lu.ma/url?url=" + slug) or "{}").get("data", {})
    ev, cal = d.get("event", {}), d.get("calendar", {})
    print(f"{slug}: {ev.get('start_at', '?')[:16]}Z {ev.get('name')} | host {cal.get('name')} ({cal.get('api_id')})")
    items = json.loads(get("https://api.lu.ma/calendar/get-items?period=future&pagination_limit=30&calendar_api_id="
                           + str(cal.get("api_id"))) or "{}").get("entries", [])
    for e in items:
        v = e["event"]
        print(f"  {v['start_at'][:16]}Z {(v.get('geo_address_info') or {}).get('city', '')} | {v['name'][:80]} | https://luma.com/{v['url']}")
    if not items:
        print("  (no future events on this calendar)")


def score(ev, prof, base):
    blob = " ".join([ev["title"], ev["host"], ev["text"]]).lower()
    goals, total = [], 0.0
    for g in prof["goals"]:
        hits = [w for w in g["keywords"] if re.search(r"(?<![a-z])" + re.escape(w.lower()) + r"(?![a-z])", blob)]
        if hits:
            # first hit carries the goal's weight, extra hits add a little
            s = g["weight"] * (1 + 0.25 * min(len(hits) - 1, 3))
            total += s
            goals.append({"goal": g["id"], "hits": hits[:4]})
    neg = [w for w in prof.get("avoid", []) if w.lower() in blob]
    total -= 4 * len(neg)
    stage = any(w in blob for w in STAGE_WORDS)
    if stage and goals:
        total += prof.get("stage_bonus", 2)
    d = km(base, ev["coord"])
    if d is not None and d > prof.get("radius_km", 80):
        total -= 3
    if ev["waitlist"]:
        total -= 0.5
    local = dt.datetime.fromisoformat(ev["start"].replace("Z", "+00:00")).astimezone(
        ZoneInfo(ev.get("tz") or prof["base"]["tz"]))
    busy = local.strftime("%Y-%m-%d") in prof.get("busy", {})
    ev.update(score=round(total, 2), goals=goals, avoid=neg, stage=stage, km=d,
              local=local.strftime("%a %d %b %H:%M"), date=local.strftime("%Y-%m-%d"),
              busy=prof.get("busy", {}).get(local.strftime("%Y-%m-%d")) if busy else None)
    return ev


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile")
    ap.add_argument("--host", nargs="+", metavar="LUMA_SLUG", help="list future events of these events' host calendars, then exit")
    ap.add_argument("--from", dest="since")
    ap.add_argument("--to", dest="until")
    ap.add_argument("--top", type=int, default=40)
    ap.add_argument("--json")
    ap.add_argument("--online", action="store_true", help="keep online events")
    a = ap.parse_args()
    if a.host:
        for slug in a.host:
            luma_host(slug.rstrip("/").split("/")[-1])
        return
    prof = json.load(open(a.profile))
    since = a.since or prof.get("from") or dt.date.today().isoformat()
    until = (a.until or prof.get("to")) + "T23:59"
    base = tuple(prof["base"]["coord"])

    evs = {}
    for q in prof["luma"]["queries"]:
        for e in luma(prof["luma"]["place_id"], q, until):
            evs.setdefault(("luma", e["id"]), e)
    for loc in prof["meetup"]["locations"]:
        for kw in prof["meetup"]["keywords"]:
            for e in meetup(loc, kw):
                evs.setdefault(("meetup", e["id"]), e)
            time.sleep(0.7)  # be polite to meetup.com

    rows = []
    for e in evs.values():
        if not (since <= e["start"][:10] <= until[:10]) or (e["online"] and not a.online):
            continue
        e = score(e, prof, base)
        if e["score"] > 0:
            rows.append(e)
    # same title on both sites -> keep the higher-scored copy
    seen, uniq = set(), []
    for e in sorted(rows, key=lambda r: -r["score"]):
        key = (re.sub(r"\W+", "", e["title"].lower())[:40], e["date"])
        if key not in seen:
            seen.add(key)
            uniq.append(e)
    uniq = uniq[: a.top]
    print(f"{len(evs)} events fetched, {len(rows)} matched a goal, showing {len(uniq)}", file=sys.stderr)
    if a.json:
        json.dump({"generated": dt.datetime.now().isoformat(timespec="seconds"), "from": since,
                   "to": until[:10], "events": uniq}, open(a.json, "w"), indent=1, default=list)
    for e in uniq:
        flags = ("🎤" if e["stage"] else "") + ("⏳" if e["waitlist"] else "") + ("⚠" + e["busy"] if e["busy"] else "")
        where = e["city"] + (f" {e['km']:.0f}km" if e["km"] is not None else "")
        g = ",".join(x["goal"] for x in e["goals"])
        print(f"{e['score']:5.1f} {e['local']:<16} {where:<22.22} {g:<20.20} {flags:<4} {e['title'][:70]}\n"
              f"      {e['url']}")


if __name__ == "__main__":
    main()
