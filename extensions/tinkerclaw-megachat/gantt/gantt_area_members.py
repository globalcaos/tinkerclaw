#!/usr/bin/env python3
"""Build the private area membership manifest from the live desk state, on every publisher pass.

Areas, roots and member chats come from the area book in tinker-ui-state.json; children follow
recorded spawns (subagents/runs.json, spawnedBy). For each member the manifest lists the chat
transcript files and, when the chat ran on a Claude worker, that worker's Claude Code logs
(found through the bridge's session map), because Claude turns keep their tool calls there.
Nothing is written here: the caller passes the result to the publisher.
"""
import json
import os
from pathlib import Path
import re

HOME = Path(os.environ.get('HOME', '~')).expanduser()
STATE = HOME / '.openclaw'
SESSIONS = STATE / 'agents' / 'main' / 'sessions'
CC_LOGS = HOME / '.claude' / 'projects'


def load(path, default):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def canonical(key):
    return key if key.startswith('agent:') else 'agent:main:' + key


def clean_title(label, key):
    # Session labels end with the last four characters of the key ("… n5rh"); the chart shows the title.
    label = (label or '').strip()
    tail = key.rsplit(':', 1)[-1][-4:]
    if label.endswith(' ' + tail):
        label = label[: -len(tail) - 1].rstrip()
    return label or None


def cc_logs_by_session(session_map, cwd_dirs):
    """openclaw session id -> list of Claude Code log files that exist."""
    found = {}
    for entry in session_map.values():
        oc, cc = entry.get('openclawSessionId'), entry.get('sessionId')
        if not oc or not cc or not re.fullmatch(r'[0-9a-f-]{36}', cc):
            continue
        for folder in cwd_dirs:
            path = folder / f'{cc}.jsonl'
            if path.is_file():
                found.setdefault(oc, set()).add(str(path))
                break
    return {k: sorted(v) for k, v in found.items()}


def reset_files(folder):
    """transcript name -> its `<name>.reset.*` files in folder, from ONE listing of the folder.

    The sessions folder holds tens of thousands of files; a glob per member listed it once per
    member on every pass (21 s of CPU each 30 s, 2026-12-24)."""
    found = {}
    try:
        with os.scandir(folder) as entries:
            for e in entries:
                base, sep, _ = e.name.partition('.reset.')
                if sep and e.is_file():
                    found.setdefault(base, []).append(str(folder / e.name))
    except OSError:
        pass
    return found


def membership(state=STATE):
    desk = load(state / 'data' / 'tinker-ui-state.json', {})
    book = json.loads(desk.get('choices', {}).get('areas:book') or '{}')
    roots = {a: canonical(k) for a, k in (book.get('roots') or {}).items()}
    areas = {a['id']: {'name': a['name'], 'root': roots[a['id']], 'members': {}}
             for a in book.get('areas', []) if a['id'] in roots}
    owner = {canonical(k): v for k, v in (book.get('chats') or {}).items()}
    titles, open_tabs = {}, set()
    for tab in desk.get('tabs', []):
        key = tab.get('sessionKey')
        if not key:
            continue
        key = canonical(key)
        if tab['id'] in (book.get('tabs') or {}):
            owner[key] = book['tabs'][tab['id']]
        if tab.get('title'):
            titles[key] = tab['title']
        open_tabs.add(key)
    for area, root in roots.items():
        owner[root] = area
    sessions = {**load(SESSIONS / 'sessions.cold.json', {}), **load(SESSIONS / 'sessions.json', {})}
    runs = [r for r in load(state / 'subagents' / 'runs.json', {}).get('runs', {}).values()
            if isinstance(r, dict) and r.get('childSessionKey')]
    # A run's parent is its requester, else the chat it was asked from (an orchestrator requests for a chat).
    candidates = {r['childSessionKey']: [k for k in (r.get('requesterSessionKey'), r.get('chatSessionKey')) if k]
                  for r in runs}
    labels = {r['childSessionKey']: r['label'] for r in runs if isinstance(r.get('label'), str) and r['label'].strip()}
    # The run record times a sub-agent strand: anatomy writes a row only when a turn ends.
    timing = {}
    for r in runs:
        start = r.get('startedAt') or r.get('createdAt')
        if isinstance(start, (int, float)):
            outcome = r.get('outcome') if isinstance(r.get('outcome'), dict) else {}
            timing[r['childSessionKey']] = {'start': int(start), 'end': r.get('endedAt'),
                                            'status': outcome.get('status'),
                                            'timeoutMs': (r.get('runTimeoutSeconds') or 0) * 1000}
    for key, entry in sessions.items():
        if ':subagent:' in key and key not in candidates and entry.get('spawnedBy'):
            candidates[key] = [entry['spawnedBy']]
    parents = {}
    for _ in range(4):  # children of children
        for child, keys in candidates.items():
            parent = next((k for k in keys if k in owner), None)
            if parent:
                parents[child] = parent
                if child not in owner:
                    owner[child] = owner[parent]
    cwd_dirs = [d for d in CC_LOGS.glob('-home-user--openclaw-jarvis-workspace*') if d.is_dir()]
    cc_logs = cc_logs_by_session(load(state / 'tinker-bridge' / 'session-map.json', {}), cwd_dirs)
    folders = (SESSIONS, STATE / 'agents' / 'main' / 'sessions-archive')
    resets = {folder: reset_files(folder) for folder in folders}
    for key, area in owner.items():
        if area not in areas:
            continue
        entry = sessions.get(key, {})
        paths = []
        name = Path(entry.get('sessionFile') or (entry.get('sessionId', '') + '.jsonl')).name
        if name != '.jsonl':
            for folder in folders:
                if (folder / name).is_file():
                    paths.append(str(folder / name))
                paths += resets[folder].get(name, [])
        areas[area]['members'][key] = {
            'parent': parents.get(key) if parents.get(key) in owner else None,
            'title': titles.get(key) or clean_title(entry.get('label'), key) or key.rsplit(':', 1)[-1],
            'state': 'open' if key in open_tabs else 'asleep',
            'paths': sorted(set(paths)),
            'ccPaths': cc_logs.get(entry.get('sessionId'), []),
        }
        if key in labels:
            areas[area]['members'][key]['label'] = labels[key]
        if key in timing:
            areas[area]['members'][key]['run'] = timing[key]
    return areas


if __name__ == '__main__':
    for area_id, area in membership().items():
        members = area['members'].values()
        print(area_id, area['name'], len(area['members']), 'chats,',
              sum(len(m['paths']) for m in members), 'transcripts,',
              sum(len(m['ccPaths']) for m in members), 'claude logs,',
              round(sum(os.path.getsize(p) for m in members for p in m['paths'] + m['ccPaths']) / 1e6), 'MB')
