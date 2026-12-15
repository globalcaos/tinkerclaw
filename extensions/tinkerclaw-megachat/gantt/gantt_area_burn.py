"""Queued burn jobs as planned items of the mega-chat Gantt (additive to feed contract v1).

The owner asked on 2026-12-11 that the token-burner queue show in the area charts by itself, with no chat
registering it. This module only reads the burners' own files; it never writes them and calls no model.

Sources and what counts as "ready" (queued, not running, not done):
- GPT and Grok lanes (scripts/burn/lanes.py): every job in `<lane>/jobs.json` that `lanes.py waiting` would
  pick: no result in `state.json`, or a `bad`/`error` result with fewer than 2 tries. The job the lane is
  running now is left out: its service is active and its last `starts` line in `lane.log` has no `ends`.
- Claude token burner: each non-comment line of `queue.jsonl` whose id has no row in `state.db` `jobs`,
  or a row still `queued`. Title and model come from the job's brief.

Area: the repository the job works on (`tinkerclaw` -> tinkerclaw, `the-business` -> business). A job
whose repository is not an area goes to tinkerclaw, where the burners live. Each source with ready jobs
becomes one lane `burn:<source>` (kind `ticket`, `source: "burn-queue"`, no asks, no segments), so the
chart draws it as a to-do row with its jobs in the TO DO NEXT column. The queues hold no dates and no
estimates, so every item is `unscheduled` with `estimateMs: null`.
"""
import json
import re
import sqlite3
import subprocess
from pathlib import Path

REPO_AREA = {'tinkerclaw': 'tinkerclaw', 'the-business': 'business'}
FALLBACK_AREA = 'tinkerclaw'
LANES = {'gpt': ('GPT', 'gpt-6.2-sol', 'ChatGPT seat'), 'grok': ('Grok', 'grok-4.6', 'SuperGrok seat')}
KINDS = {'review': 'Code review', 'tests': 'Unit tests', 'doccheck': 'Doc against code', 'translate': 'Translation'}
PREFIX = re.compile(r'^(grokreview|review|tests|doc|translate)-(tc-|biz-)?')
HASH = re.compile(r'-[0-9a-f]{8}$')
JOB_TITLE = re.compile(r'^# Job: .*? of (.+)$', re.M)


def service_active(lane):
    """A running oneshot reads 'activating'; anything else means no tick is working now."""
    try:
        r = subprocess.run(['systemctl', '--user', 'is-active', f'burn-lane-{lane}.service'],
                           capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return False
    return r.stdout.strip() in ('active', 'activating', 'reloading')


def running_job(log, active):
    if not active:
        return None
    try:
        lines = log.read_text(errors='replace').splitlines()[-200:]
    except OSError:
        return None
    for line in reversed(lines):
        words = line.split()
        if len(words) >= 4 and words[2] in ('starts', 'ends'):
            return words[3] if words[2] == 'starts' else None
    return None


def area_of(repo, areas):
    area = REPO_AREA.get(Path(repo or '').name)
    return area if area in areas else (FALLBACK_AREA if FALLBACK_AREA in areas else None)


def files_line(targets):
    names = [t.split('/')[-1] for t in targets or []]
    return ', '.join(names[:3]) + (f' +{len(names) - 3} more' if len(names) > 3 else '')


def lane_jobs(root, lane, active):
    name, model, seat = LANES[lane]
    jobs = json.loads((root / lane / 'jobs.json').read_text())['jobs']
    done = json.loads((root / lane / 'state.json').read_text()).get('jobs', {})
    now = running_job(root / lane / 'lane.log', active(lane))
    for job in jobs:
        old = done.get(job['id'])
        if job['id'] == now or (old and not (old.get('status') in ('bad', 'error') and old.get('tries', 0) < 2)):
            continue
        short = HASH.sub('', PREFIX.sub('', job['id'])).replace('-', ' ')
        retry = f"retry {old['tries'] + 1} after {old['status']}" if old else None
        yield job.get('repo'), {
            'kind': 'planned', 'title': f"{KINDS.get(job['kind'], job['kind'])}: {short}",
            'detail': ' · '.join(x for x in (f'{name} lane, {model} ({seat})', files_line(job.get('targets')), retry) if x),
            'estimateMs': None, 'need': None, 'startAt': None, 'endAt': None, 'notBeforeAt': None,
            'schedule': 'unscheduled', 'ref': job['id']}


def claude_jobs(home):
    queue = [json.loads(line) for line in (home / 'queue.jsonl').read_text().splitlines()
             if line.strip() and not line.startswith('#')]
    with sqlite3.connect((home / 'state.db').resolve().as_uri() + '?mode=ro', uri=True) as db:
        status = dict(db.execute('SELECT id, status FROM jobs'))
    seats = [s.get('id') for s in json.loads((home / 'config.json').read_text()).get('seats', [])]
    for job in queue:
        if status.get(job['id'], 'queued') != 'queued':
            continue
        try:
            brief = json.loads((home / 'briefs' / f"{job['id']}.json").read_text())
        except (OSError, ValueError):
            brief = {}
        found = JOB_TITLE.search(brief.get('prompt', ''))
        repo = next((job['verify'][i + 1] for i, a in enumerate(job.get('verify', [])[:-1]) if a == '--root'), None)
        model = ' '.join(x for x in (brief.get('model'), brief.get('effort')) if x)
        yield repo, {
            'kind': 'planned', 'title': found.group(1).strip()[:120] if found else job['id'],
            'detail': ' · '.join(x for x in (f"Claude burner, seat {', '.join(seats) or 'none'}", model,
                                             f"{job.get('agents', 1)} agent(s)") if x),
            'estimateMs': None, 'need': None, 'startAt': None, 'endAt': None, 'notBeforeAt': None,
            'schedule': 'unscheduled', 'ref': job['id']}


def burn_lanes(areas, lanes_root=None, burner_home=None, active=service_active):
    """-> {area id: [lane entries]}. A source that cannot be read is skipped and named on stdout."""
    lanes_root = lanes_root or Path.home() / '.local/share/burn-lanes'
    burner_home = burner_home or Path.home() / '.local/share/token-burner'
    sources = [(lane, f'🔥 {LANES[lane][0]} burn queue', lambda lane=lane: lane_jobs(lanes_root, lane, active))
               for lane in LANES]
    sources.append(('claude', '🔥 Claude burner queue', lambda: claude_jobs(burner_home)))
    out = {}
    for source, title, read in sources:
        per_area = {}
        try:
            for repo, item in read():
                area = area_of(repo, areas)
                if area:
                    per_area.setdefault(area, []).append(item)
        except (OSError, ValueError, KeyError, TypeError, sqlite3.Error) as e:
            print(f'burn queue {source} unreadable: {type(e).__name__}', flush=True)
            continue
        for area, items in per_area.items():
            out.setdefault(area, []).append({
                'id': f'burn:{source}', 'kind': 'ticket', 'source': 'burn-queue',
                'title': f'{title} · {len(items)} ready', 'state': 'idle', 'domain': None,
                'firstAt': None, 'lastAt': None, 'asks': [], 'segments': [], 'pending': items})
    return out
