#!/usr/bin/env python3
"""Download the latin woff2 files of a Google Fonts css2 URL into a folder and write fonts.css next to them.

Usage: fetch-fonts.py '<https://fonts.googleapis.com/css2?family=...>' <poster-folder>/src/fonts

fonts.css gets one @font-face per face with src:url(fonts/<file>). The poster generator replaces each
url(...) with the file as a base64 data URL (a small fonts_css() function), so the HTML prints
with no network. Only the latin subset is kept: look at accents and special letters in the tiles.
"""
import pathlib
import re
import sys
import urllib.request

# Google answers woff2 only to a current desktop browser.
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"


def main(url, out):
    out = pathlib.Path(out)
    out.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    css = urllib.request.urlopen(req, timeout=20).read().decode()
    faces, seen = [], {}
    for subset, body in re.findall(r"/\* ([a-z-]+) \*/\s*@font-face \{(.*?)\}", css, re.S):
        if subset != "latin":
            continue
        fam = re.search(r"font-family: '([^']+)'", body).group(1)
        style = re.search(r"font-style: (\w+)", body).group(1)
        wght = re.search(r"font-weight: ([\d ]+)", body).group(1).strip()
        src = re.search(r"url\((https://[^)]+)\)", body).group(1)
        if src not in seen:
            seen[src] = f"{fam.replace(' ', '')}-{style}-{wght.replace(' ', '_')}.woff2"
            urllib.request.urlretrieve(src, out / seen[src])
        faces.append(f"@font-face{{font-family:'{fam}';font-style:{style};font-weight:{wght};"
                     f"src:url(fonts/{seen[src]}) format('woff2')}}")
    if not faces:
        sys.exit("no latin @font-face in the answer: check the URL")
    (out / "fonts.css").write_text("\n".join(faces) + "\n")
    print(f"{len(seen)} files, {len(faces)} faces -> {out}/fonts.css")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
