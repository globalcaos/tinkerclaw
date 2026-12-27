# memory-index-compact.py

Shrinks a Claude Code auto-memory index (MEMORY.md, cut at 24.4 KB when loaded) without losing a word: it moves the lines you name, verbatim, to MEMORY-ARCHIVE.md under a dated header, keeps a FOUNDATION block pinned, and checks that no link is lost.

```
MEMORY_DIR=path/to/memory python3 memory-index-compact.py move 'words from one line' --dry-run
```

**Needs:** Python 3 standard library.

**Licence:** MIT.
