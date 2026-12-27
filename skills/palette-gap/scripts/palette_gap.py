#!/usr/bin/env python3
"""palette-gap: find the colours that are least confusable with an existing palette.

Method (the architect, 2026-10-21): put every colour that can appear on screen as a point in RGB space. Throw
`--samples` random points, measure each one's distance to its NEAREST existing colour, keep the point
whose nearest neighbour is farthest (the biggest gap). Add it to the palette and repeat, so the next
pick also stays clear of the previous picks. n rounds give n candidates, best gap first.

Usage:
  palette_gap.py --from <file|dir>... [--add '#hex,...'] [--blend-over '#1a1510,#f6efe2']
                 [--n 10] [--samples 1000] [--seed 7] [--space rgb|lab]
                 [--hue 290-345] [--sat 0.25-1] [--light 0.35-0.75] [--html out.html] [--json]

  --from        files or folders to scan for #rgb, #rrggbb, #rrggbbaa, rgb() and rgba() colours
  --blend-over  backgrounds a semi-transparent colour is drawn on; each blend becomes a point
  --hue/--sat/--light  keep only candidates inside this HSL band (hue in degrees, others 0..1)
  --space       rgb = plain Euclidean RGB (the default, as specified); lab = CIELAB, closer to what
                eyes confuse
"""
import argparse, colorsys, json, math, os, random, re, sys

HEX = re.compile(r"#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b")
NUM = r"(\d+(?:\.\d+)?|\.\d+)"
RGBF = re.compile(rf"rgba?\(\s*{NUM}[\s,]+{NUM}[\s,]+{NUM}(?:\s*[,/]\s*({NUM[1:-1]}%?))?\s*\)")
EXT = (".css", ".ts", ".js", ".html", ".svg", ".scss", ".md", ".json")


def parse_hex(h):
    h = h.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    r, g, b = (int(h[i:i + 2], 16) for i in (0, 2, 4))
    a = int(h[6:8], 16) / 255 if len(h) == 8 else 1.0
    return (r, g, b, a)


def scan(paths):
    found = set()
    files = []
    for p in paths:
        if os.path.isdir(p):
            for root, dirs, fs in os.walk(p):
                dirs[:] = [d for d in dirs if d not in ("node_modules", "dist", ".git")]
                files += [os.path.join(root, f) for f in fs if f.endswith(EXT) and ".test." not in f]
        elif os.path.isfile(p):
            files.append(p)
    for f in files:
        try:
            text = open(f, errors="ignore").read()
        except OSError:
            continue
        for m in HEX.finditer(text):
            found.add(parse_hex(m.group(0)))
        for m in RGBF.finditer(text):
            r, g, b = (min(255, float(x)) for x in m.group(1, 2, 3))
            a = m.group(4)
            a = 1.0 if a is None else (float(a[:-1]) / 100 if a.endswith("%") else float(a))
            found.add((round(r), round(g), round(b), min(1.0, a)))
    return found, len(files)


def to_points(colours, bgs):
    pts = set()
    for r, g, b, a in colours:
        if a >= 0.999 or not bgs:
            pts.add((r, g, b))
            continue
        if a < 0.02:
            continue  # invisible
        for br, bgg, bb in bgs:
            pts.add(tuple(round(a * c + (1 - a) * d) for c, d in ((r, br), (g, bgg), (b, bb))))
    return sorted(pts)


def srgb_to_lab(p):
    def lin(c):
        c /= 255
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (lin(c) for c in p)
    x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047
    y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883
    f = lambda t: t ** (1 / 3) if t > 0.008856 else 7.787 * t + 16 / 116
    fx, fy, fz = f(x), f(y), f(z)
    return (116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz))


def band(arg, lo, hi):
    if not arg:
        return (lo, hi)
    a, b = arg.split("-")
    return (float(a), float(b))


def in_band(p, hue, sat, light):
    h, l, s = colorsys.rgb_to_hls(*(c / 255 for c in p))
    hd = h * 360
    hok = hue[0] <= hd <= hue[1] if hue[0] <= hue[1] else (hd >= hue[0] or hd <= hue[1])
    return hok and sat[0] <= s <= sat[1] and light[0] <= l <= light[1]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--from", dest="src", nargs="+", default=[])
    ap.add_argument("--add", default="", help="extra existing colours, comma-separated hex")
    ap.add_argument("--blend-over", default="")
    ap.add_argument("--n", type=int, default=10)
    ap.add_argument("--samples", type=int, default=1000)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--space", choices=("rgb", "lab"), default="rgb")
    ap.add_argument("--hue"); ap.add_argument("--sat"); ap.add_argument("--light")
    ap.add_argument("--html"); ap.add_argument("--json", action="store_true")
    o = ap.parse_args()

    colours, nfiles = scan(o.src)
    for h in filter(None, (x.strip() for x in o.add.split(","))):
        colours.add(parse_hex(h))
    bgs = [parse_hex(h)[:3] for h in filter(None, (x.strip() for x in o.blend_over.split(",")))]
    palette = to_points(colours, bgs)
    if not palette:
        sys.exit("no colours found")
    key = srgb_to_lab if o.space == "lab" else (lambda p: p)
    pal_k = [key(p) for p in palette]
    hue, sat, light = band(o.hue, 0, 360), band(o.sat, 0, 1), band(o.light, 0, 1)
    rng = random.Random(o.seed)

    picks = []
    for i in range(o.n):
        best, best_d, tries = None, -1.0, 0
        kept = 0
        while kept < o.samples and tries < o.samples * 200:
            tries += 1
            c = (rng.randrange(256), rng.randrange(256), rng.randrange(256))
            if not in_band(c, hue, sat, light):
                continue
            kept += 1
            kc = key(c)
            d = min(math.dist(kc, q) for q in pal_k)
            if d > best_d:
                best, best_d = c, d
        if best is None:
            sys.exit("no candidate inside the band; widen --hue/--sat/--light")
        near = min(range(len(palette)), key=lambda j: math.dist(key(best), pal_k[j]))
        picks.append({"rank": i + 1, "hex": "#%02x%02x%02x" % best, "gap": round(best_d, 1),
                      "nearest": "#%02x%02x%02x" % palette[near]})
        palette.append(best); pal_k.append(key(best))

    out = {"files": nfiles, "existing": len(palette) - len(picks), "space": o.space, "picks": picks}
    if o.json:
        print(json.dumps(out, indent=1))
    else:
        print(f"{nfiles} files, {out['existing']} existing colour points, space={o.space}")
        for p in picks:
            print(f"{p['rank']:>2}  {p['hex']}  gap {p['gap']:>6}  nearest existing {p['nearest']}")
    if o.html:
        cells = "".join(
            f'<div style="width:150px;padding:8px;border-radius:4px 10px 10px 4px;border:1px solid {p["hex"]};'
            f'border-left:4px solid {p["hex"]};background:color-mix(in srgb,{p["hex"]} 16%,var(--bg))">'
            f'<b style="color:{p["hex"]}">{p["rank"]} · {p["hex"]}</b><br>gap {p["gap"]}<br>'
            f'<span style="color:{p["nearest"]}">■</span> nearest {p["nearest"]}</div>' for p in picks)
        page = ('<style>body{margin:0;font:12px Georgia,serif}.r{display:flex;flex-wrap:wrap;gap:8px;padding:10px}'
                '.d{--bg:#1a1510;background:#1a1510;color:#e8dcc8}.c{--bg:#f6efe2;background:#f6efe2;color:#3b2a1a}</style>'
                f'<div class="r d">{cells}</div><div class="r c">{cells}</div>')
        open(o.html, "w").write(page)


if __name__ == "__main__":
    main()
