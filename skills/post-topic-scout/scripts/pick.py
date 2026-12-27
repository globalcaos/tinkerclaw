#!/usr/bin/env python3
# Pick post topics: score = traffic / competition x intent fit x trend.
# Reads <dir>/ranked.csv (demand, trend), <dir>/competition.jsonl (measured top 10) and <dir>/intent.json (judgements).
# Usage: python3 -I pick.py <research-dir> [--top 10] [--todo 15]
#   --todo N: the N best traffic/competition terms that have NO judgement yet, with their result titles, to read and judge.
import csv, json, sys
d = sys.argv[1]
arg = lambda k, v: int(sys.argv[sys.argv.index(k) + 1]) if k in sys.argv else v
TOP, TODO = arg("--top", 10), arg("--todo", 15)
rk = {r["term"]: r for r in csv.DictReader(open(f"{d}/ranked.csv"))}
comp = {}
for l in open(f"{d}/competition.jsonl"):
    c = json.loads(l); comp[c["term"]] = c
judged = {k: v for k, v in json.load(open(f"{d}/intent.json")).items() if not k.startswith("_")}
TREND = {"rising": 1.3, "falling": 0.8}
def ratio(t): return float(rk[t]["demand"] or 0) / max(0.15, comp[t]["competition"])
rows = []
for t, j in judged.items():
    if t not in comp: print(f"not measured, skipped: {t}"); continue
    s = ratio(t) * j["fit"] * TREND.get(rk[t]["slope"], 1.0)
    rows.append((s, t, j))
rows.sort(reverse=True)
print(f"{'#':>2} {'score':>5} {'traffic':>7} {'comp':>4} {'fit':>3} {'trend':<7} term  ->  title")
for i, (s, t, j) in enumerate([r for r in rows if not r[2]["title"].startswith("(")][:TOP], 1):
    print(f"{i:>2} {s:5.2f} {float(rk[t]['demand']):7.2f} {comp[t]['competition']:4.2f} {j['fit']:3.1f} {rk[t]['slope']:<7} {t}  ->  {j['title']}")
    print(f"      intent: {j['intent']} | gap: {j['gap']} | ours: {j['asset']}")
todo = sorted((t for t in comp if t not in judged and t in rk), key=ratio, reverse=True)[:TODO]
if todo:
    print(f"\nNOT JUDGED YET (best traffic/competition first): read each top 10, add a judgement to intent.json")
    for t in todo:
        print(f"  {ratio(t):5.2f} {t}: " + " / ".join(r["title"][:40] for r in comp[t]["results"][:5]))
