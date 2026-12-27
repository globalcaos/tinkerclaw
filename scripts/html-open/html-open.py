#!/usr/bin/env python3
"""Structure-only check of a packed HTML file. Never prints the file.

  python3 -I html-open.py <file.html> [other.html ...]

What it is for: answering "this HTML does not open" without dumping a 50 MB
data-URL (fonts, films, images) into the model. A model provider refused a whole
turn after an inspect printed 400 bytes of a WOFF2 data-URL.
How it was derived: that turn's file/head/tail probe; SharePoint/Teams often
refuse a 50 MB one-file deck even when the document is well-formed.
What would change it: a new packed-deck format, or a host that opens 50 MB HTML.

Prints labeled lines (size, newlines, longest line, tag balance, data-URL
payload by mime, SharePoint-hostile flags). Exit 2 if truncated/empty/nul;
exit 0 if it is a closed HTML document (a large packed file can still fail
in OneDrive — that flag is printed, not an error).
"""
from __future__ import annotations

import os
import re
import sys
import tempfile

CHUNK = 1 << 20
HEAD_N = 4096
TAIL_N = 4096
# Never emit more than this many decoded characters from the document itself.
SNIP = 80


def _snip(s: str) -> str:
    s = re.sub(r"data:[^\"')\s]+", "data:…", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s[:SNIP]


def scan(path: str) -> dict:
    st = os.stat(path)
    size = st.st_size
    newlines = 0
    nuls = 0
    longest = 0
    cur = 0
    head = b""
    tail = b""
    n_script = n_script_close = 0
    n_style = n_style_close = 0
    n_html_close = n_body_close = 0
    data_n = 0
    data_bytes = 0
    data_by: dict[str, list[int]] = {}
    film_n = 0
    film_bytes = 0
    # Stream data:mime;base64,<payload> and <script type="text/plain"> blobs.
    # Never decode. Some packed decks carry films as plain-script base64, not data-URLs.
    mode = 0  # 0 hunt data:  1 mime  2 payload
    hunt = b""
    mime_buf = bytearray()
    payload_len = 0
    seps = {34, 39, 41, 32, 10, 13}  # " ' ) space newline — ';' is part of data:mime;base64
    film = 0  # 0 hunt  1 in <script...>  2 in text/plain body
    stag = bytearray()
    shunt = b""
    film_len = 0

    def commit_data():
        nonlocal data_n, data_bytes, mode, mime_buf, payload_len
        if mode != 2:
            return
        mime = bytes(mime_buf).decode("ascii", "replace").split(";", 1)[0] or "?"
        slot = data_by.setdefault(mime, [0, 0])
        slot[0] += 1
        slot[1] += payload_len
        data_n += 1
        data_bytes += payload_len
        mode = 0
        mime_buf = bytearray()
        payload_len = 0

    def commit_film():
        nonlocal film_n, film_bytes, film, film_len, stag, shunt
        if film == 2 and film_len:
            film_n += 1
            film_bytes += film_len
        film = 0
        film_len = 0
        stag = bytearray()
        shunt = b""

    with open(path, "rb") as f:
        while True:
            chunk = f.read(CHUNK)
            if not chunk:
                break
            if len(head) < HEAD_N:
                head += chunk[: HEAD_N - len(head)]
            tail = (tail + chunk)[-TAIL_N:]
            nuls += chunk.count(b"\0")
            newlines += chunk.count(b"\n")
            i = 0
            n = len(chunk)
            while i < n:
                b = chunk[i]
                if b in (10, 13):
                    if cur > longest:
                        longest = cur
                    cur = 0
                else:
                    cur += 1
                if mode == 2:
                    if b in seps:
                        commit_data()
                    else:
                        payload_len += 1
                    i += 1
                    continue
                if mode == 1:
                    if b == 44:  # comma starts payload
                        mode = 2
                        payload_len = 0
                    elif b in (34, 39, 41, 32, 10, 13):  # " ' ) space newline — not a URL
                        mode = 0
                        mime_buf = bytearray()
                    else:
                        if len(mime_buf) < 80:
                            mime_buf.append(b)
                    i += 1
                    continue
                hunt = (hunt + bytes([b]))[-5:]
                if hunt == b"data:":
                    mode = 1
                    mime_buf = bytearray()
                    hunt = b""
                # <script type="text/plain" id="v-…">base64</script>
                if film == 0:
                    if b == 60:  # <
                        film = 1
                        stag = bytearray([b])
                    # else stay hunting
                elif film == 1:
                    if len(stag) < 200:
                        stag.append(b)
                    if b == 62:  # >
                        tag = bytes(stag).lower()
                        if tag.startswith(b"<script") and b"text/plain" in tag:
                            film = 2
                            film_len = 0
                        else:
                            film = 0
                            stag = bytearray()
                elif film == 2:
                    shunt = (shunt + bytes([b]))[-9:]
                    film_len += 1
                    if shunt.lower() == b"</script>":
                        film_len = max(0, film_len - 9)
                        commit_film()
                i += 1
            low = chunk.lower()
            n_script += low.count(b"<script")
            n_script_close += low.count(b"</script>")
            n_style += low.count(b"<style")
            n_style_close += low.count(b"</style>")
            n_html_close += low.count(b"</html>")
            n_body_close += low.count(b"</body>")
        if cur > longest:
            longest = cur
        commit_data()
        commit_film()

    head_t = head.decode("utf-8", "replace")
    tail_t = tail.decode("utf-8", "replace")
    title = ""
    m = re.search(r"<title>(.*?)</title>", head_t, re.I | re.S)
    if m:
        title = _snip(m.group(1))
    doctype = _snip(head_t[:120])
    closed = ("</html>" in tail_t.lower()) and ("</body>" in tail_t.lower())
    flags = []
    if size == 0:
        flags.append("empty")
    if nuls:
        flags.append("nul-bytes")
    if not closed:
        flags.append("unclosed")
    if size >= 15 * 1024 * 1024:
        flags.append("over-15MB-sharepoint-hostile")
    if longest >= 65534:
        flags.append("line-at-file-limit")
    elif longest >= 32768:
        flags.append("very-long-line")
    if data_bytes + film_bytes >= 10 * 1024 * 1024:
        flags.append("packed-payload")
    return {
        "path": os.path.abspath(path),
        "bytes": size,
        "mtime": int(st.st_mtime),
        "newlines": newlines,
        "nuls": nuls,
        "longest_line": longest,
        "doctype": doctype,
        "title": title,
        "script": (n_script, n_script_close),
        "style": (n_style, n_style_close),
        "html_close": n_html_close,
        "body_close": n_body_close,
        "closed": closed,
        "data_urls": data_n,
        "data_payload_bytes": data_bytes,
        "data_by_mime": data_by,
        "film_scripts": film_n,
        "film_bytes": film_bytes,
        "flags": flags,
    }


def report(info: dict) -> None:
    print("path", info["path"])
    print("bytes", info["bytes"])
    print("mtime", info["mtime"])
    print("newlines", info["newlines"], "nuls", info["nuls"], "longest_line", info["longest_line"])
    print("doctype", info["doctype"] or "(none)")
    print("title", info["title"] or "(none)")
    print("script", "%d/%d" % info["script"], "style", "%d/%d" % info["style"],
          "html_close", info["html_close"], "body_close", info["body_close"],
          "closed", info["closed"])
    print("data_urls", info["data_urls"], "payload_bytes", info["data_payload_bytes"])
    for mime, (n, b) in sorted(info["data_by_mime"].items(), key=lambda kv: -kv[1][1]):
        print("  data", mime, "n", n, "bytes", b)
    print("film_scripts", info["film_scripts"], "film_bytes", info["film_bytes"])
    print("flags", ",".join(info["flags"]) if info["flags"] else "ok")
    print("note never dump this file; packed payloads are data-URLs and film scripts")


def self_test() -> int:
    d = tempfile.mkdtemp(prefix="html-open-")
    ok = os.path.join(d, "ok.html")
    bad = os.path.join(d, "bad.html")
    with open(ok, "w", encoding="utf-8") as f:
        f.write("<!doctype html><html><head><title>t</title></head><body>x</body></html>\n")
    with open(bad, "w", encoding="utf-8") as f:
        f.write("<!doctype html><html><head><title>t</title></head><body>no close")
    a, b = scan(ok), scan(bad)
    assert a["closed"] and not a["flags"], a
    assert "unclosed" in b["flags"], b
    # packed data-URL must be counted, never printed
    packed = os.path.join(d, "packed.html")
    payload = "A" * 2000
    html = ('<!doctype html><html><head><title>p</title>'
            f'<style>@font-face{{src:url("data:font/woff2;base64,{payload}")}}</style>'
            "</head><body></body></html>")
    open(packed, "w", encoding="utf-8").write(html)
    p = scan(packed)
    assert p["data_urls"] == 1 and p["data_payload_bytes"] == 2000, p
    assert "font/woff2" in p["data_by_mime"], p
    film = os.path.join(d, "film.html")
    blob = "B" * 5000
    open(film, "w", encoding="utf-8").write(
        '<!doctype html><html><head><title>f</title></head><body>'+
        f'<script type="text/plain" id="v-x">{blob}</script></body></html>')
    q = scan(film)
    assert q["film_scripts"] == 1 and q["film_bytes"] == 5000, q
    os.remove(ok); os.remove(bad); os.remove(packed); os.remove(film); os.rmdir(d)
    print("self-test ok")
    return 0


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[1] == "--self-test":
        return self_test()
    if len(argv) < 2 or argv[1] in ("-h", "--help"):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    rc = 0
    prev = None
    for i, p in enumerate(argv[1:]):
        if not os.path.isfile(p):
            print("missing", p, file=sys.stderr)
            rc = 2
            continue
        info = scan(p)
        if i:
            print("---")
        report(info)
        if prev is not None:
            print("delta_bytes", info["bytes"] - prev["bytes"])
        prev = info
        if info["bytes"] == 0 or info["nuls"] or not info["closed"]:
            rc = 2
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv))
