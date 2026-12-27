"""HTML presentations. Keep the reader shell trusted and deck bytes confined to a sandbox."""
from html.parser import HTMLParser
from pathlib import Path
import json
import re
import secrets
from urllib.parse import quote, unquote

WEB = Path(__file__).resolve().parent / "viewer/web"
HTML = (".html", ".htm")
DOCUMENTS = (".pdf", *HTML)


def reader(root):
    """Reuse the shipped toolbar, including IDs used by the reader's own controls."""
    page = (WEB / "viewer.html").read_text(encoding="utf-8")
    page = re.sub(r"<script\b[^>]*>.*?</script>", "", page, flags=re.S | re.I)
    page = page.replace("default-src 'none';", "default-src 'none'; frame-src 'self';")
    # Keep a navigation inside the frame on the isolated route, too.
    page = page.replace("</head>", '<meta http-equiv="Content-Security-Policy" '
                        f'content="frame-src {_sources(Path())}">\n</head>')
    page = page.replace("PDF.js viewer", "Presentation")
    # Local file-picker previews use srcdoc, which also inherits this page's CSP.
    nonce = secrets.token_urlsafe(24)
    page = page.replace("script-src 'self'", f"script-src 'self' 'nonce-{nonce}'")
    page = page.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'")
    scripts = '<link rel="stylesheet" href="deck.css">\n'
    for name in ("deck", "deck-speak", "deck-comments"):
        scripts += f'<script type="module" nonce="{nonce}" src="{name}.js"></script>\n'
    page = page.replace("</head>", scripts + "</head>")
    if root:
        page = re.sub(r'((?:href|src)=")(?!#)', r'\1viewer/web/', page)
    return page.encode()


def _target(link, papers, roots):
    target = link.resolve()
    if target.suffix.lower() not in HTML or not target.is_file():
        return None
    if target.is_relative_to(papers) or (link.is_symlink() and any(target.is_relative_to(r) for r in roots)):
        return target
    return None


def resource(papers, roots, path):
    """Return a file and its URL directory. A linked deck names its real asset directory.
    Never follow a sibling symlink out of that directory, or expose arbitrary papers as assets.
    """
    rel = Path(unquote(path))
    if rel.is_absolute() or ".." in rel.parts or "\\" in str(rel) or "\0" in str(rel):
        return None
    if not rel.name or any(p.startswith(".") for p in rel.parts):
        return None
    link = papers / rel
    if link.suffix.lower() in HTML:
        target = _target(link, papers, roots)
        return (target, rel.parent) if target else None

    # A relative URL carries no referrer. Anchor it at the closest deck folder.
    for folder in rel.parents:
        directory = papers / folder
        if not directory.is_dir() or directory.resolve() != directory:
            continue
        for anchor in directory.iterdir():
            if anchor.suffix.lower() not in HTML:
                continue
            deck = _target(anchor, papers, roots)
            if not deck:
                continue
            base = deck.parent
            asset = (base / rel.relative_to(folder)).resolve()
            if asset.is_relative_to(base) and asset.is_file() and asset.suffix.lower() not in HTML:
                return asset, folder
    return None


def _sources(folder):
    # 'self' alone also admits /api/* images, styles and scripts. Intersect it with a
    # path policy. Tinker's /pdf/ proxy rewrites Host, so do not guess the public host.
    directory = (quote(folder.as_posix(), safe="/") + "/") if folder.parts else ""
    return " ".join(f"{scheme}://*:*/{prefix}deck-frame/{directory}"
                       for scheme in ("http", "https") for prefix in ("", "pdf/"))


def headers(folder, nonce, printing=False):
    sources = _sources(folder)
    sandbox = "sandbox allow-scripts" + (" allow-modals" if printing else "")
    # A nonce authorizes external scripts too. Enforce origin, directory and inline
    # nonce in independent policies, so no one of the three can bypass the others.
    policy = (f"{sandbox}; default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; "
              "style-src 'self' 'unsafe-inline'; "
              "img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; "
              "connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none', "
              f"script-src {sources} 'unsafe-inline' 'unsafe-eval'; style-src {sources} 'unsafe-inline'; "
              f"img-src {sources} data: blob:; font-src {sources} data:; media-src {sources} data: blob:, "
              f"script-src 'self' 'unsafe-eval' 'nonce-{nonce}'; script-src-attr 'unsafe-inline'")
    return {"Content-Security-Policy": policy, "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer", "X-DNS-Prefetch-Control": "off"}


def print_copy(data, nonce, printing):
    """Only our print helper runs in the standalone tab. Never grant the deck a nonce."""
    # A print tab has no parent frame-src policy to constrain its navigation. Parse the
    # source as data, and remove active content and redirects before attaching any nodes.
    source = json.dumps(data.decode("utf-8-sig", "replace"), ensure_ascii=False).replace("<", r"\u003c")
    show = 'addEventListener("load", () => requestAnimationFrame(() => window.print()));' if printing else ""
    return (f'<!doctype html><meta charset="utf-8"><script type="module" nonce="{nonce}">\n'
            f'const doc = new DOMParser().parseFromString({source}, "text/html");\n'
            'for (const el of doc.querySelectorAll("script,meta[http-equiv],base,iframe,object,embed,link:not([rel~=stylesheet])")) el.remove();\n'
            'doc.documentElement.inert = true;\n'
            'document.documentElement.replaceWith(doc.documentElement);\n'
            f'{show}\n</script>').encode()


class _Scripts(HTMLParser):
    """Locate real tags without reserializing the deck or interpreting JS strings as markup."""
    def __init__(self, source):
        super().__init__(convert_charrefs=False)
        self.starts = [0] + [m.end() for m in re.finditer("\n", source)]
        self.head = None
        self.scripts = []
        self.feed(source)
        self.close()

    def handle_starttag(self, tag, attrs):
        line, col = self.getpos()
        pos = self.starts[line - 1] + col
        if tag == "head" and self.head is None:
            self.head = pos + len(self.get_starttag_text())
        if tag == "script" and "src" not in dict(attrs):
            self.scripts.append(pos + len("<script"))


def inject(data, nonce):
    # With a nonce, CSP ignores unsafe-inline. Author scripts need the nonce too.
    source = data.decode("utf-8-sig", "replace")
    tags = _Scripts(source)
    pos = tags.head
    if pos is None:
        pos = re.match(r"\s*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>\s*)?", source, re.I).end()
    shim = (WEB / "deck-shim.js").read_text(encoding="utf-8").replace("</script", r"<\/script")
    edits = [(pos, f'<script nonce="{nonce}">{shim}</script>')]
    edits.extend((p, f' nonce="{nonce}"') for p in tags.scripts)
    parts = []
    start = 0
    for end, insert in sorted(edits):
        parts.extend((source[start:end], insert))
        start = end
    return ("".join(parts) + source[start:]).encode()
