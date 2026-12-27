#!/usr/bin/env python3
"""Read-only: split Claude Code tool time by tool kind over N days.
Usage: tool-time-split.py DAYS GLOB   e.g. tool-time-split.py 3 '~/.claude/projects/*/*.jsonl'
Prints, per kind, the count, p50/p90 seconds and total hours, plus prompt -> first model event latency."""
import glob, json, os, sys, time, re, collections
from datetime import datetime
days = float(sys.argv[1]); pat = os.path.expanduser(sys.argv[2])
cut = time.time() - days * 86400
uses = {}; dur = collections.defaultdict(list); seen = set()
first_tok = []  # user prompt -> first assistant event
def ts(e): return datetime.fromisoformat(e['timestamp'].replace('Z', '+00:00')).timestamp()
def kind(name, inp):
    if name != 'Bash': return name if not name.startswith('mcp__') else 'mcp'
    c = (inp or {}).get('command', '')
    if re.search(r'\bsleep\b|for i in \$\(seq', c): return 'Bash:wait-loop'
    if re.search(r'\bssh\b|\bscp\b|rsync', c): return 'Bash:remote'
    if re.search(r'curl|wget|gateway call|openclaw ', c): return 'Bash:net/gateway'
    if re.search(r'vitest|pnpm|tsc|tsdown|npm |node .*build|git (merge|rebase|worktree)', c): return 'Bash:build/test/git'
    return 'Bash:local'
for f in glob.glob(pat):
    if os.path.getmtime(f) < cut: continue
    last_user = None
    for line in open(f, errors='ignore'):
        try: e = json.loads(line)
        except ValueError: continue
        if e.get('isSidechain') or 'timestamp' not in e: continue
        t = ts(e)
        if t < cut: continue
        c = (e.get('message') or {}).get('content')
        blocks = c if isinstance(c, list) else []
        if e.get('type') == 'assistant':
            if last_user is not None:
                first_tok.append(t - last_user); last_user = None
            for b in blocks:
                if isinstance(b, dict) and b.get('type') == 'tool_use':
                    uses[b['id']] = (t, kind(b.get('name', ''), b.get('input')))
        elif e.get('type') == 'user':
            res = [b for b in blocks if isinstance(b, dict) and b.get('type') == 'tool_result']
            if not res and not e.get('isMeta'): last_user = t
            for b in res:
                u = uses.get(b.get('tool_use_id'))
                if u and b['tool_use_id'] not in seen and 0 <= t - u[0] < 1800:
                    seen.add(b['tool_use_id']); dur[u[1]].append(t - u[0])
def p(v, q): v = sorted(v); return v[min(len(v) - 1, int(q * len(v)))]
tot = sum(sum(v) for v in dur.values()) or 1
for k, v in sorted(dur.items(), key=lambda kv: -sum(kv[1])):
    print(f"{k:22s} n={len(v):6d} p50={p(v,.5):7.2f}s p90={p(v,.9):7.1f}s total={sum(v)/3600:6.1f}h {100*sum(v)/tot:4.0f}%")
if first_tok:
    print(f"prompt->first model event n={len(first_tok)} p50={p(first_tok,.5):.1f}s p90={p(first_tok,.9):.1f}s")
