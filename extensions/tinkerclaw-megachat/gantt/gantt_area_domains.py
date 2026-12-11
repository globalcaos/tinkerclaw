#!/usr/bin/env python3
"""Give each area's work an area of knowledge (domain) and a stable colour. Run by hand or after a
first publish; never from the HTTP handler and never on a timer (each run spends a Claude seat).

Reads the private snapshots (`<out>/<area>/all.json`), writes `<domains>/<area>.json`:
  {"version", "domains": [{id, name, what, color, keywords}], "lanes": {lane: id}, "asks": {ask: id}}
The file is the owner's to edit (rename, merge, recolour). A second run keeps every domain, colour
and assignment already there and classifies only asks that have none. Colours come from skill
palette-gap, measured against the Tinker backgrounds, text and reserved colours (2026-12-11 run).
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

# palette_gap.py --add '#f6efe2,#1a1510,#3b2f24,#796d61,#FF69B4,#8b6fae,#cd5c5c,#ffffff,#c0392b'
#   --space lab --sat 0.38-0.68 --light 0.36-0.56 --n 10 --seed 1211 --samples 4000
PALETTE = ['#2ed42b', '#322ad3', '#d7bf31', '#3ad5a2', '#2bb6d6', '#618a2e', '#d22fd6', '#a26a20',
           '#24349a', '#8f296a']
BATCH = 250


def ask_model(prompt, model):
    out = subprocess.run(['claude', '-p', '--model', model, '--output-format', 'text',
                          '--disallowedTools', 'Bash,Edit,Write,Read,WebFetch,WebSearch,Agent'],
                         input=prompt, capture_output=True, text=True, timeout=900)
    if out.returncode:
        raise RuntimeError(f'claude exited {out.returncode}: {out.stderr[-400:]}')
    return out.stdout


def json_in(text):
    match = re.search(r'\{.*\}', text, re.S)
    return json.loads(match.group(0))


def propose(area, lanes, sample, model):
    lines = '\n'.join(f'L{i}|{title}' for i, (_, title) in enumerate(lanes))
    asks = '\n'.join(f'- {t}' for t in sample)
    reply = ask_model(f"""You sort the work of one project area into areas of knowledge (domains).
Area: {area}
Its chats (L<n>|title):
{lines}

A sample of what was asked in them:
{asks}

Propose between 4 and 10 domains that really cover this work, from the most worked to the least.
Each: a short id (lowercase, hyphens), a name of 1-4 plain English words, one line on what it covers,
and 3-8 lowercase keywords that would appear in a chat title of that domain.
Then give each chat L<n> its main domain id.
Answer with ONLY this JSON, nothing else:
{{"domains":[{{"id":"...","name":"...","what":"...","keywords":["..."]}}],"lanes":{{"L0":"<domain id>"}}}}""", model)
    return json_in(reply)


def assign(domains, items, model):
    menu = '\n'.join(f"{d['id']}: {d['name']} - {d['what']}" for d in domains)
    out = {}
    for start in range(0, len(items), BATCH):
        part = items[start:start + BATCH]
        lines = '\n'.join(f'{i}|{chat}|{text}' for i, (_, chat, text) in enumerate(part))
        reply = ask_model(f"""Domains:
{menu}

For each numbered piece of work below (number|chat|what was asked), pick the ONE domain it belongs to.
Answer with ONLY lines "number domain-id", one per piece, nothing else.

{lines}""", model)
        ids = {d['id'] for d in domains}
        for number, domain in re.findall(r'(?m)^\s*(\d+)\s+([a-z0-9-]+)\s*$', reply):
            if int(number) < len(part) and domain in ids:
                out[part[int(number)][0]] = domain
    return out


def classify(area_id, snapshot, target, model, assign_model):
    data = json.loads(snapshot.read_text())
    old = json.loads(target.read_text()) if target.exists() else None
    lanes = [(l['id'], l['title'] or l['id']) for l in data['lanes']]
    titles = dict(lanes)
    work = []
    for l in data['lanes']:
        asks = {a['id']: a for a in l['asks']}
        for s in l['segments']:
            a = asks.get(s['ask'])
            if a and a.get('text') and a['origin'] in ('owner', 'butler'):
                work.append((a['id'], titles[l['id']], a['text'][:220]))
    work = list({w[0]: w for w in work}.values())
    if old:
        result = old
    else:
        sample = [w[2] for w in work[:: max(1, len(work) // 120)]][:120]
        proposed = propose(data['area']['name'], lanes, sample, model)
        domains = proposed['domains'][:10]
        for d, color in zip(domains, PALETTE):
            d['color'] = color
        lane_map = {}
        for label, domain in proposed.get('lanes', {}).items():
            if re.fullmatch(r'L\d+', label) and int(label[1:]) < len(lanes):
                lane_map[lanes[int(label[1:])][0]] = domain
        result = {'domains': domains, 'lanes': lane_map, 'asks': {}}
    todo = [w for w in work if w[0] not in result['asks']]
    if todo:
        result['asks'].update(assign(result['domains'], todo, assign_model))
    body = json.dumps({k: result[k] for k in ('domains', 'lanes', 'asks')}, sort_keys=True)
    result['version'] = hashlib.sha256(body.encode()).hexdigest()[:12]
    with tempfile.NamedTemporaryFile('w', dir=target.parent, delete=False) as f:
        json.dump(result, f, ensure_ascii=False, indent=1)
    Path(f.name).replace(target)
    print(area_id, len(result['domains']), 'domains,', len(result['lanes']), 'chats,',
          len(result['asks']), 'asks placed,', len(todo), 'new this run', flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--out', type=Path, required=True, help='snapshot folder of the publisher')
    p.add_argument('--domains', type=Path, required=True)
    p.add_argument('--area', action='append', help='only these areas')
    p.add_argument('--model', default='claude-opus-5-5', help='the pass that proposes the domains')
    p.add_argument('--assign-model', default='claude-sonnet-5-5', help='the pass that places each ask')
    args = p.parse_args()
    os.umask(0o077)
    args.domains.mkdir(mode=0o700, parents=True, exist_ok=True)
    for folder in sorted(args.out.iterdir()):
        if folder.is_dir() and (folder / 'all.json').exists() and (not args.area or folder.name in args.area):
            classify(folder.name, folder / 'all.json', args.domains / f'{folder.name}.json', args.model, args.assign_model)


if __name__ == '__main__':
    main()
