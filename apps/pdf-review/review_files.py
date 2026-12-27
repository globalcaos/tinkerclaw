"""Reader file types and the shared desktop/phone link layout."""
import hashlib
from pathlib import Path

DECK_SUFFIXES = (".html", ".htm")
READER_SUFFIXES = (".pdf", *DECK_SUFFIXES)


def open_link(root, paper):
    folder = hashlib.sha1(str(paper.parent).encode()).hexdigest()[:10]
    return root / "papers" / "open" / folder / paper.name


def link_paper(root: Path, paper: Path) -> str:
    """Return a decoded served path. Never overwrite a real file under papers/."""
    link = open_link(root, paper)
    link.parent.mkdir(parents=True, exist_ok=True)
    if link.is_symlink():
        if link.resolve() != paper:
            link.unlink()
    elif link.exists():
        raise RuntimeError(f"{link} is a real file, not a link this viewer made; leaving it alone")
    if not link.is_symlink():
        link.symlink_to(paper)
    return "/" + link.relative_to(root).as_posix()
