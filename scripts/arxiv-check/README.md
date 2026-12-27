# arxiv-check.py

Checks every arXiv ID in a draft against arXiv's own record in one call, and finds quoted numbers or phrases in each paper's text (via ar5iv).

```
python3 arxiv-check.py DRAFT.md --find 2103.08808:66.7
```

**Needs:** Python 3 standard library. Sends only arXiv IDs to arxiv.org and ar5iv.labs.arxiv.org.

**Licence:** MIT.
