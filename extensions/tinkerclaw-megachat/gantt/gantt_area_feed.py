#!/usr/bin/env python3
"""Build a private, staged area snapshot from inventory record exports."""
import argparse
import bisect
import collections
from datetime import datetime
import hashlib
import html
import json
from pathlib import Path
import re
import tempfile
import time

GAP_MS = 120_000
CLOCK_MS = 2_000


def millis(value):
    try:
        # A trailing Z is ISO too; Python before 3.11 refuses it.
        return int(datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000)
    except (AttributeError, TypeError, ValueError):
        return None


def stable(*fields):
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()[:24]


def plain(value, limit):
    return ' '.join(html.unescape(re.sub(r'<[^>]+>', '', value or '')).split()[:limit])


RUNNING_MAX_MS = 6 * 3600_000
NEAR_MS = 2 * 60_000


def domain_of(domains, key, ask_id, title):
    """The domain map is owner-editable: asks first, then the chat, then the chat title's keywords."""
    if not domains:
        return None
    hit = (domains.get('asks') or {}).get(ask_id) or (domains.get('lanes') or {}).get(key)
    if hit:
        return hit
    low = (title or '').lower()
    for item in domains.get('domains', []):
        if any(word and word.lower() in low for word in item.get('keywords', [])):
            return item['id']
    return None


def attach(segments, cues):
    """Each proved cue goes on the piece whose time holds it, else the nearest piece within two hours."""
    if not segments:
        return 0
    lost = 0
    for at, kind, label, ref, url in sorted(cues, key=lambda cue: cue[0]):
        best = None
        for s in segments:
            end = s['end'] if s['end'] is not None else at
            gap = 0 if s['start'] - NEAR_MS <= at <= end + NEAR_MS else min(abs(at - s['start']), abs(at - end))
            if best is None or gap < best[0]:
                best = (gap, s)
        if best[0] > 2 * 3600_000:
            lost += 1
            continue
        piece = best[1]
        if kind == 'picture':
            piece['pictures'].append({'at': at, 'url': url, 'title': label})
        else:
            piece.setdefault('cues', []).append({'kind': kind, 'at': at, 'label': label, 'ref': ref})
    return lost


def plain_line(line):
    """pending-decisions.mjs plainLine: one line, its markdown and a leading speaker mark off."""
    line = re.sub(r'^(\*\*|__)[^*_\n]{1,40}?(?::\1|\1:)\s*', '', line.strip())
    line = re.sub(r'^(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)', '', line)
    line = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', r'\1', line)
    line = re.sub(r'(\*\*|__|~~|`+)', '', line)
    line = re.sub(r'(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s.,;:!?)]|$)', r'\1\2', line)
    return ' '.join(line.split())


def report_title(parts):
    """The report's title from its replies' candidates (see gantt_area_update.title_parts), as the page folds it."""
    parts = [p for p in parts if p]
    points = next((p[0] for p in reversed(parts) if p[0]), None)
    line = points or next((p[1] for p in parts if p[1]), None) or next(
        (p[2] for p in parts if p[2] and plain_line(p[2])), None)
    title = plain_line(line or '')[:120].rstrip()
    return None if not title or title.startswith(('/', '!')) else title


def lane(key, data, root, rows, domains=None, now=None):
    now = now or int(__import__('time').time() * 1000)
    prompts, replies, runs, cues, context = {}, {}, {}, [], []
    for row in rows:
        if row[0] == 'message':
            _, _, _, mid, raw_at, role, model, reason, summary, *extras = row
            at = millis(raw_at)
            if at is None or not mid:
                continue
            if role == 'user':
                prompts[(at, mid)] = {'id': stable(key, 'ask', mid, at),
                                      'text': plain(extras[0], 50) if extras and extras[0] else None,
                                      'origin': extras[1] if len(extras) > 1 else None,
                                      'start': at, 'end': None, 'state': 'open', 'result': ''}
                if len(extras) > 2 and extras[2]:
                    prompts[(at, mid)]['from'] = extras[2]
            elif role == 'assistant':
                replies[(at, mid)] = (plain(summary, 30) or None, model, reason, extras[0] if extras else None)
        elif row[0] == 'cue':
            _, _, _, _, at, kind, label, ref, extra = row
            if isinstance(at, int):
                cues.append((at, kind, label, ref, extra))
        elif row[0] == 'context':
            # One record per source event (gantt_area_context.py): same time and values stay two events.
            _, _, _, identity, at, item = row
            if isinstance(at, int) and isinstance(item, dict):
                context.append((at, identity, item))
        elif row[0] == 'anatomy':
            _, _, rid, run, turn, at, duration, reason, model, _ = row
            if not isinstance(at, int):
                continue
            if duration is None and now - at < RUNNING_MAX_MS:
                end = None  # a turn without a duration yet is running now
            elif not isinstance(duration, int) or duration < 0:
                continue
            else:
                end = at + duration
            identity = run or f'row:{rid}'
            old = runs.get(identity)
            if old:
                ends = None if end is None or old[1] is None else max(old[1], end)
                runs[identity] = (min(old[0], at), ends, model or old[2], reason or old[3])
            else:
                runs[identity] = (at, end, model, reason)
    prompt_keys = sorted(prompts)
    reply_keys = sorted(replies)
    segments = []
    gaps = []
    runs = sorted((start, end, identity, model, reason) for identity, (start, end, model, reason) in runs.items())
    runs = [(start, now if end is None else end, identity, model, reason, end is None)
            for start, end, identity, model, reason in runs]
    # Assign a reply only to the same ask window and to one timed run, ending nearest the reply.
    candidates = collections.defaultdict(list)
    for i, (start, end, *_rest) in enumerate(runs):
        ask_pos = bisect.bisect_right(prompt_keys, (start + CLOCK_MS, '\U0010ffff')) - 1
        lower = max(start - CLOCK_MS, prompt_keys[ask_pos][0]) if ask_pos >= 0 else start - CLOCK_MS
        upper = min(end + CLOCK_MS, prompt_keys[ask_pos + 1][0] - 1) if ask_pos + 1 < len(prompt_keys) else end + CLOCK_MS
        for reply in reply_keys[bisect.bisect_left(reply_keys, (lower, '')):bisect.bisect_right(reply_keys, (upper, '\U0010ffff'))]:
            candidates[reply].append((abs(end - reply[0]), i))
    matched = collections.defaultdict(list)
    for reply, eligible in candidates.items():
        matched[min(eligible)[1]].append(reply)
    for i, (start, end, identity, model, reason, live) in enumerate(runs):
        pos = bisect.bisect_right(prompt_keys, (start + CLOCK_MS, '\U0010ffff')) - 1
        ask = prompts[prompt_keys[pos]] if pos >= 0 else None
        ask_id = ask['id'] if ask else None
        summary = next((replies[r][0] for r in reversed(matched[i]) if replies[r][0]), None)
        if ask is not None and matched[i]:
            final = next((r for r in reversed(matched[i]) if replies[r][2] in ('stop', 'end_turn')), None)
            if final:
                ask.update(end=max(ask['start'], final[0]), state='done', result=summary or '')
        status = 'running' if live else 'cut' if reason in ('aborted', 'cancelled', 'interrupted') else 'failed' if reason in ('failed', 'error') else 'done'
        previous = segments[-1] if segments else None
        if previous and ask_id and previous['ask'] == ask_id and previous['status'] == status == 'done' and previous['model'] == model:
            gap = start - previous['end']
            gaps.append(gap)
            if gap <= GAP_MS:
                previous['end'] = max(end, previous['end'])
                previous['turns'] += 1
                if summary:
                    previous.update(summary=summary, summarySource='record')
                continue
        segments.append({'id': stable(key, 'segment', identity), 'ask': ask_id, 'start': start,
                         'end': None if live else end, 'status': status,
                         'domain': domain_of(domains, key, ask_id, data.get('title')), 'summary': summary,
                         'summarySource': 'record' if summary else 'none', 'model': model,
                         'turns': 1, 'pictures': [], 'open': {'session': key, 'turn': None}})
    # Turns no timed run covers (a Claude-worker turn still running, a turn cut by a restart, an attempt a
    # guard stopped): a piece from the transcript, ask to last reply. Asks a run covers keep their run's bars.
    covered = {bisect.bisect_right(prompt_keys, (start + CLOCK_MS, '\U0010ffff')) - 1 for start, *_ in runs}
    for pos, ask_key in enumerate(prompt_keys):
        if pos in covered:
            continue
        upper = (prompt_keys[pos + 1][0], '') if pos + 1 < len(prompt_keys) else (float('inf'), '')
        window = reply_keys[bisect.bisect_left(reply_keys, (ask_key[0], '')):bisect.bisect_left(reply_keys, upper)]
        if not window:
            continue
        ask = prompts[ask_key]
        last = window[-1][0]
        final = next((r for r in reversed(window) if replies[r][2] in ('stop', 'end_turn')), None)
        later = pos + 1 < len(prompt_keys)
        summary = next((replies[r][0] for r in reversed(window) if replies[r][0]), None)
        if final:
            status = 'done'
            ask.update(end=max(ask['start'], final[0]), state='done', result=summary or '')
        elif not later and now - max(last, ask['start']) < RUNNING_MAX_MS:
            status = 'running'  # the lane's last ask, no final reply yet; a later ask means it was cut
        else:
            status = 'cut'
        segments.append({'id': stable(key, 'segment', 'transcript', ask['id']), 'ask': ask['id'],
                         'start': ask['start'], 'end': None if status == 'running' else last, 'status': status,
                         'domain': domain_of(domains, key, ask['id'], data.get('title')), 'summary': summary,
                         'summarySource': 'record' if summary else 'none',
                         'model': next((replies[r][1] for r in reversed(window) if replies[r][1]), None),
                         'turns': 1, 'pictures': [], 'open': {'session': key, 'turn': None},
                         'evidence': 'transcript'})
    segments.sort(key=lambda s: s['start'])
    asks = [prompts[k] for k in prompt_keys]
    for pos, ask in enumerate(asks):
        ask['domain'] = domain_of(domains, key, ask['id'], data.get('title'))
        if ask.get('from'):
            # A report: its title from the answers up to the next prompt. snapshots() moves it onto the link.
            upper = (prompt_keys[pos + 1][0], '') if pos + 1 < len(prompt_keys) else (float('inf'), '')
            window = reply_keys[bisect.bisect_left(reply_keys, (ask['start'], '')):bisect.bisect_left(reply_keys, upper)]
            title = report_title([replies[r][3] for r in window])
            if title:
                ask['reportTitle'] = title
    attach(segments, cues)
    starts = [item['start'] for item in segments + asks]
    ends = [s['end'] or now for s in segments] + [a['end'] or a['start'] for a in asks]
    worked = collections.Counter()
    for s in segments:
        if s['domain']:
            worked[s['domain']] += (s['end'] or now) - s['start']
    running = any(s['end'] is None for s in segments)
    state = 'running' if running else {'open': 'idle'}.get(data.get('state'), data.get('state'))
    entry = {'id': key, 'kind': 'trunk' if key == root else 'ticket',
             'title': data.get('title'), 'state': state,
             'domain': worked.most_common(1)[0][0] if worked else domain_of(domains, key, None, data.get('title')),
             'firstAt': min(starts, default=None), 'lastAt': max(ends, default=None),
             'asks': asks, 'segments': segments, 'pending': []}
    if context:
        entry['contextEvents'] = [item for _, _, item in sorted(context, key=lambda c: (c[0], c[1]))]
    if key != root and data['parent']:
        entry.update(kind='child', childKind='subagent', parent=data['parent'])
    return entry, gaps


def snapshots(area_id, area, rows, out, now, plans, coverage, recovered, project=None, domains=None, extra=(),
              longjobs=None):
    lanes, gaps = [], []
    for key, info in area['members'].items():
        parent = recovered.get(key, {}).get('parent')
        if parent in area['members'] and key != area['root']:
            info = dict(info, parent=parent)
        entry, observed = (project(key, info, area['root'], domains) if project else
                           lane(key, info, area['root'], rows[key], domains, now))
        entry['pending'] = plans.get(key, [])
        lanes.append(entry)
        gaps.extend(observed)
    # Lanes that are not chats (the burn queues, gantt_area_burn.py): drawn as to-do rows, never part of links.
    lanes.extend(extra)
    dates = [entry['firstAt'] for entry in lanes if entry['firstAt'] is not None]
    dates += [entry['contextEvents'][0]['at'] for entry in lanes if entry.get('contextEvents')]
    start = min(dates, default=now)
    # Strands: the child runs that worked for a lane (sub-agent lanes of this area, long-job records).
    from gantt_area_strands import subagent_strand
    by_key = {entry['id']: entry for entry in lanes}
    strands = longjobs(start) if longjobs else {}
    for entry in lanes:
        if ':subagent:' in entry['id'] and entry.get('parent') in by_key:
            member = area['members'][entry['id']]
            strand = subagent_strand(entry, member.get('label'), member.get('run'), now)
            if strand:
                strands.setdefault(entry['parent'], []).append(strand)
    for key, found in strands.items():
        if key in by_key:
            by_key[key]['strands'] = sorted((dict(x, domain=by_key[key]['domain']) for x in found),
                                            key=lambda x: x['start'])
    midnight = datetime.fromtimestamp(now / 1000).replace(hour=0, minute=0, second=0, microsecond=0)
    presets = {'all': start, 'today': int(midnight.timestamp() * 1000), '3d': now - 259200000,
               'week': now - 604800000}
    base = {'contract': 1, 'area': {'id': area_id, 'name': area['name'], 'root': area['root']},
            'generatedAt': now, 'domains': [], 'links': []}
    palette = [dict((k, d[k]) for k in ('id', 'name', 'what', 'color') if k in d)
               for d in (domains or {}).get('domains', [])]
    if coverage is not None:
        base['planCoverage'] = coverage
    root = area['root']
    titles = {entry['id']: entry['title'] for entry in lanes}
    # Splits and merges from the records: a butler-marked prompt in a ticket is a dispatch from the
    # mega-chat; a mega-chat prompt that names its sender (FROM) is that ticket's report coming back.
    recorded = []
    report_titles = {ask['id']: ask.pop('reportTitle') for entry in lanes for ask in entry['asks'] if 'reportTitle' in ask}
    for entry in lanes:
        for ask in entry['asks']:
            if entry['id'] != root and ask.get('origin') == 'butler':
                recorded.append(('dispatch', root, entry['id'], ask))
            elif entry['id'] == root and ask.get('from') in titles and ask['from'] != root:
                recorded.append(('report', ask['from'], root, ask))
    links = [{'id': stable(kind, a, b, ask['id']), 'kind': kind,
              'from': {'lane': a, 'at': ask['start']}, 'to': {'lane': b, 'at': ask['start']},
              'group': None, 'note': (('Sent to ' + (titles.get(b) or b)) if kind == 'dispatch'
                                      else ((titles.get(a) or a) + ' reported back')) + (': ' + ask['text'] if ask.get('text') else ''),
              'evidence': 'record', **({'title': report_titles[ask['id']]} if kind == 'report' and ask['id'] in report_titles else {})}
             for kind, a, b, ask in recorded]
    links += [{'id': stable('spawn', parent, key, data['recordId']), 'kind': 'spawn',
              'from': {'lane': parent, 'at': at}, 'to': {'lane': key, 'at': at},
              'group': None, 'note': None, 'evidence': 'record'}
             for key, data in recovered.items() if key in area['members']
             and (parent := data['parent']) in area['members'] and (at := millis(data['at'])) is not None]
    dst = out / area_id
    dst.mkdir(mode=0o700, exist_ok=True)
    if dst.is_symlink() or dst.stat().st_mode & 0o077:
        raise PermissionError('Use a private 0700 area directory')
    for preset, lower in presets.items():
        visible = []
        for entry in lanes:
            segments = [s for s in entry['segments'] if (s['end'] or now) >= lower and s['start'] <= now]
            ask_ids = {s['ask'] for s in segments}
            asks = [a for a in entry['asks'] if a['id'] in ask_ids or (a['end'] or now) >= lower]
            shown = dict(entry, segments=segments, asks=asks)
            shown.pop('strands', None)
            shown.pop('contextEvents', None)
            events = [x for x in entry.get('contextEvents', ()) if lower <= x['at'] <= now]
            if events:
                shown['contextEvents'] = events
            strands = [x for x in entry.get('strands', ()) if (x['end'] or now) >= lower and x['start'] <= now]
            if strands:
                shown['strands'] = strands
            visible.append(shown)
        pieces = [s for entry in visible for s in entry['segments']]
        span = lambda s: max(0, min(s['end'] or now, now) - max(s['start'], lower))
        worked = sum(span(s) for s in pieces)
        per_domain = collections.Counter()
        for s in pieces:
            if s['domain']:
                per_domain[s['domain']] += span(s)
        legend = [dict(d, workedMs=per_domain.get(d['id'], 0)) for d in palette]
        value = dict(base, domains=legend, links=[link for link in links if lower <= link['from']['at'] <= now], range={'from': lower, 'to': now}, lanes=visible,
                     totals={'running': sum(s['end'] is None for s in pieces), 'waitingOwner': 0, 'pending': sum(len(l['pending']) for l in visible),
                             'done': sum(s['status'] == 'done' for s in pieces), 'workedMs': worked})
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=dst, delete=False) as f:
            json.dump(value, f, ensure_ascii=False, separators=(',', ':'))
        Path(f.name).replace(dst / (preset + '.json'))
    pieces = [s for entry in lanes for s in entry['segments']]
    counts = dict(collections.Counter(s['summarySource'] for s in pieces))
    print(area_id, len(lanes), len(pieces), counts, 'allBytes', (dst / 'all.json').stat().st_size,
          'eligibleGaps', len(gaps), 'withinGap', sum(g <= GAP_MS for g in gaps), flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('records', type=Path)
    p.add_argument('membership', type=Path)
    p.add_argument('out', type=Path)
    p.add_argument('--boards', type=Path)
    p.add_argument('--recovered', type=Path)
    args = p.parse_args()
    from gantt_area_plans import board_plans

    recovered = json.loads(args.recovered.read_text()) if args.recovered else {}
    args.out.mkdir(mode=0o700, exist_ok=True)
    now = time.time_ns() // 1_000_000
    for area_id, area in json.loads(args.membership.read_text()).items():
        grouped = collections.defaultdict(list)
        with (args.records / f'{area_id}.records.jsonl').open() as f:
            for row in map(json.loads, f):
                grouped[row[1]].append(row)
        plans, coverage = board_plans(args.boards, area['members']) if args.boards else ({}, None)
        snapshots(area_id, area, grouped, args.out, now, plans, coverage, recovered)


if __name__ == '__main__':
    main()
