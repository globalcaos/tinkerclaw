"""Project registered board plans without the legacy renderer's synthetic dates."""
import json
import math
from pathlib import Path

from gantt_area_feed import millis, plain


def duration(record):
    for key, factor in [('est_minutes', 60_000), ('est_hours', 3_600_000)]:
        value = record.get(key)
        if type(value) in (float, int) and math.isfinite(value) and value > 0:
            return int(value * factor)
    return None


def pending_items(plan):
    phases = plan['phases']
    real = {t['label'].split()[0] for p in phases for t in p.get('tasks', []) + p.get('auto_tasks', [])
            if t.get('segments') and isinstance(t.get('label'), str) and t['label'].strip()}
    for phase in phases:
        tasks = phase.get('tasks', []) + phase.get('auto_tasks', [])
        planned = phase.get('status') in ('planned', 'next')
        if phase.get('status') in ('done', 'closed', 'cancelled', 'canceled', 'dropped'):
            continue
        for item in (tasks or [phase] if planned else tasks):
            label = item.get('label')
            if not isinstance(label, str) or not label.strip():
                continue
            if item.get('status') in ('done', 'closed', 'cancelled', 'canceled', 'dropped'):
                continue
            estimate = duration(item)
            if estimate is None and item is phase:
                estimate = duration(phase)
            if item.get('segments') or (item is not phase and label.split()[0] in real):
                continue
            if not planned and estimate is None and item.get('status') not in ('planned', 'next'):
                continue
            start, end = millis(item.get('start')), millis(item.get('end') or item.get('expect_until'))
            lower = millis(item.get('not_before'))
            if start is not None and end is not None and end < start:
                end = None
            detail = ' · '.join(plain(str(value), 25) for value in (
                item.get('note'), item.get('waits') or phase.get('waits'),
                f"After {item['after']}" if item.get('after') else None,
                f"After phase {item['after_phase']}" if item.get('after_phase') else None,
            ) if value)
            yield {'kind': 'planned', 'title': plain(label, 30), 'detail': detail,
                   'estimateMs': estimate, 'need': None, 'startAt': start, 'endAt': end,
                   'notBeforeAt': lower, 'schedule': 'dated' if start is not None or end is not None else 'unscheduled'}


def board_plans(board_file, members):
    """Return items by owner lane; a missing file is not an absent board."""
    try:
        boards = json.loads(board_file.read_text())['boards']
    except (OSError, ValueError, TypeError, KeyError):
        return {}, None
    if not isinstance(boards, dict):
        return {}, None
    coverage = {'registered': 0, 'readable': 0}
    entries = {}
    for key in members.keys() & boards.keys():
        coverage['registered'] += 1
        try:
            plan = json.loads(Path(boards[key]['plan']).read_text())
            entries[key] = list(pending_items(plan))
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            continue
        coverage['readable'] += 1
    return entries, coverage
