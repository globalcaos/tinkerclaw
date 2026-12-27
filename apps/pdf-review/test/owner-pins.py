"""Review owners (2026-12-23): a PDF inside a scope of ~/.config/pdf-review/owners wakes that scope's session on Apply,
even after an editor chat rebuilt it (md2pdf re-registers the builder in origins.json) or made a new version.
Runs on the module, with its own owners file and folders; the live origins.json is only read, never written.
Usage: python3 test/owner-pins.py"""
import importlib.util, os, sys, tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
tmp = Path(tempfile.mkdtemp(prefix="owner-pins-"))
pack, deep, outside = tmp / "pack dir", tmp / "pack dir" / "deep", tmp / "other"
for d in (pack, deep, outside):
    d.mkdir(parents=True)
for f in (pack / "a.pdf", deep / "b.pdf", outside / "c.pdf", tmp / "brief.pdf"):
    f.write_bytes(b"%PDF-1.4\n%%EOF\n")
conf = tmp / "owners"
conf.write_text(f"# review owners\n{pack} agent:main:tinker:root\n{deep} agent:main:tinker:deep\n"
                f"{tmp / 'brief.pdf'} agent:main:tinker:root\n\nbroken-line-without-session\n{outside} v2\n")
os.environ["PDF_REVIEW_OWNERS"] = str(conf)
spec = importlib.util.spec_from_file_location("pdfserver", HERE / "server.py")
srv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(srv)
srv.load_origins = lambda: {"/papers/x/c.pdf": "agent:main:tinker:builder", "/papers/x/a.pdf": "agent:main:tinker:editor"}

ok = True
def check(name, got, want):
    global ok
    ok &= got == want
    print(("PASS " if got == want else "FAIL ") + f"{name}: {got!r}")

check("a PDF in a scope (path with a space) has the scope's owner", srv.pinned_owner(pack / "a.pdf"), "agent:main:tinker:root")
check("the deepest scope wins", srv.pinned_owner(deep / "b.pdf"), "agent:main:tinker:deep")
check("a file scope matches that file", srv.pinned_owner(tmp / "brief.pdf"), "agent:main:tinker:root")
check("a PDF outside every scope has none", srv.pinned_owner(outside / "c.pdf"), None)
check("a new version not yet registered is pinned", srv.pinned_owner(pack / "a-v2.pdf"), "agent:main:tinker:root")
# owner_of resolves the served link: point fake links at the files
links = tmp / "papers" / "x"
links.mkdir(parents=True)
(links / "a.pdf").symlink_to(pack / "a.pdf")
(links / "c.pdf").symlink_to(outside / "c.pdf")
srv.ROOT = tmp
check("an editor's re-registration does not move a pinned PDF", srv.owner_of("/papers/x/a.pdf"), "agent:main:tinker:root")
check("outside a scope the builder stays the owner", srv.owner_of("/papers/x/c.pdf"), "agent:main:tinker:builder")
conf.unlink()
check("no owners file: the builder again", srv.owner_of("/papers/x/a.pdf"), "agent:main:tinker:editor")
sys.exit(0 if ok else 1)
