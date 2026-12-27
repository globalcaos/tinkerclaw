# tool-time-split.py

Reads Claude Code session logs and splits tool time by kind (wait loops, remote calls, network, build/test/git, local, each tool), with p50/p90 and totals, plus the delay from a prompt to the first model event. Shows where a session's time goes.

```
python3 tool-time-split.py 3 '~/.claude/projects/*/*.jsonl'
```

**Needs:** Python 3 standard library. Read-only.

**Licence:** MIT.
