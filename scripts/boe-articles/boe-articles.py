#!/usr/bin/env python3
"""Print selected articles (or keyword hits) from a consolidated BOE law.

usage: boe-articles.py BOE-ID "30,31,32" [--grep word1,word2]
  e.g. boe-articles.py BOE-A-2000-24019 "104,105" --grep "plazo"   (consolidated text on boe.es)
"""
import html
import re
import subprocess
import sys

boe_id = sys.argv[1]
arts = [a.strip() for a in sys.argv[2].split(",") if a.strip()]
greps = []
if "--grep" in sys.argv:
    greps = [g.lower() for g in sys.argv[sys.argv.index("--grep") + 1].split(",")]

url = f"https://www.boe.es/buscar/act.php?id={boe_id}"
raw = subprocess.run(
    ["curl", "-sL", "--max-time", "60", "-A", "Mozilla/5.0", url],
    capture_output=True, text=True, errors="replace",
).stdout
text = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", raw, flags=re.S)
text = re.sub(r"<br\s*/?>|</p>|</h\d>|</li>", "\n", text)
text = html.unescape(re.sub(r"<[^>]+>", " ", text))
lines = [re.sub(r"\s+", " ", l).strip() for l in text.split("\n")]
lines = [l for l in lines if l]
print(f"# {boe_id}: {len(lines)} lines")

heads = [i for i, l in enumerate(lines) if re.match(r"^Art[íi]culo \d+", l)]
for a in arts:
    best = None
    for idx, i in enumerate(heads):
        if re.match(rf"^Art[íi]culo {a}\b\.?", lines[i]):
            end = heads[idx + 1] if idx + 1 < len(heads) else i + 40
            span = sum(len(x) for x in lines[i:end])
            if best is None or span > best[0]:
                best = (span, i, end)
    if best:
        print("\n" + "\n".join(lines[best[1]:best[2]])[:6000])
    else:
        print(f"\n[Artículo {a} not found]")

for g in greps:
    hits = [i for i, l in enumerate(lines) if g in l.lower()]
    print(f"\n## grep '{g}': {len(hits)} lines")
    for i in hits[:12]:
        print(f"- {lines[i][:600]}")
