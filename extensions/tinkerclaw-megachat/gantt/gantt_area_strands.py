"""Strands (contract field 4): child runs that worked for a lane, only from records.

Long jobs come from `<longjobs dir>/lj-<id>/state.json`. A pass makes one LongJobs: it stats each record once,
reads a record only when the snapshot's widest range needs it (its state.json changed since that range began),
and never reads one twice. Sub-agent strands come from the area's own child lanes (subagent_strand).
"""
import json
import os

from gantt_area_feed import RUNNING_MAX_MS, stable

STATUS = {'done': 'done', 'failed': 'failed', 'stopped': 'cut', 'running': 'running'}


def canonical(key):
    return key if key.startswith('agent:') else 'agent:main:' + key


def longjob_strand(record, now):
    if not isinstance(record, dict):
        return None
    session, start, updated = record.get('session'), record.get('startedAt'), record.get('updatedAt')
    status = STATUS.get(record.get('status'))
    if not isinstance(session, str) or not session or not isinstance(start, int) or not status:
        return None
    if not isinstance(updated, int) or updated < start:
        updated = start
    if status == 'running' and now - updated >= RUNNING_MAX_MS:
        status = 'cut'  # no heartbeat for six hours: the job died without writing its end (as for timed runs)
    label = record.get('label') if isinstance(record.get('label'), str) and record['label'].strip() else None
    job = str(record.get('id') or '')
    return canonical(session), {'id': stable('strand', 'longjob', job, start), 'kind': 'longjob',
                                'label': (label or job)[:80], 'start': start,
                                'end': None if status == 'running' else updated, 'status': status}


class LongJobs:
    def __init__(self, folder, now):
        self.now, self.found, self.read = now, [], {}
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    if not entry.name.startswith('lj-') or not entry.is_dir(follow_symlinks=False):
                        continue
                    path = os.path.join(entry.path, 'state.json')
                    try:
                        self.found.append((os.stat(path).st_mtime_ns // 1_000_000, path))
                    except OSError:
                        continue
        except OSError:
            pass

    def __call__(self, since):
        """{lane key: [strand]} for every record whose state.json changed at or after `since` (ms)."""
        out = {}
        for mtime, path in self.found:
            if mtime < since:
                continue
            if path not in self.read:
                try:
                    with open(path, encoding='utf-8') as f:
                        self.read[path] = longjob_strand(json.load(f), self.now)
                except (OSError, ValueError):
                    self.read[path] = None
            if self.read[path]:
                key, strand = self.read[path]
                out.setdefault(key, []).append(strand)
        return out


def subagent_strand(entry, label, run=None, now=None):
    """A sub-agent lane as a strand of its parent. Timed by its run record (runs.json) when there is one,
    because anatomy writes a row only when a turn ends (a running sub-agent has none); else by its own
    anatomy rows (its timed segments)."""
    if run and isinstance(run.get('start'), int):
        end, status = run.get('end'), run.get('status')
        if not isinstance(end, (int, float)):
            end = None
            limit = run.get('timeoutMs') or 0
            if limit and now is not None and run['start'] + limit < now:
                end, status = run['start'] + limit, 'timeout'  # never closed: drawn as cut at its own limit
        state = ('running' if end is None else 'done' if status in (None, 'ok', 'done')
                 else 'cut' if status in ('timeout', 'killed') else 'failed')
        return {'id': stable('strand', 'subagent', entry['id']), 'kind': 'subagent',
                'label': (label or entry.get('title') or entry['id'])[:80], 'start': run['start'],
                'end': None if end is None else int(end), 'status': state}
    timed = sorted((s for s in entry['segments'] if 'evidence' not in s), key=lambda s: s['start'])
    if not timed:
        return None
    running = any(s['end'] is None for s in timed)
    last = timed[-1]['status']
    return {'id': stable('strand', 'subagent', entry['id']), 'kind': 'subagent',
            'label': (label or entry.get('title') or entry['id'])[:80], 'start': timed[0]['start'],
            'end': None if running else max(s['end'] for s in timed),
            'status': 'running' if running else last if last in ('cut', 'failed') else 'done'}
