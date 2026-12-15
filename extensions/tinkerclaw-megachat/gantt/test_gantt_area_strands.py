"""Synthetic records only: strands (contract field 4) from long-job records and sub-agent lanes."""
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import gantt_area_members
from gantt_area_strands import LongJobs, subagent_strand
from gantt_area_update import update

LANE, CHILD = 'agent:main:tinker:abc12345', 'agent:main:subagent:e3234c5b-0000'
H = 3600_000


def job(folder, name, mtime_ms, **record):
    (folder / name).mkdir()
    path = folder / name / 'state.json'
    path.write_text(json.dumps(record))
    os.utime(path, ns=(mtime_ms * 1_000_000, mtime_ms * 1_000_000))


class StrandTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_longjobs_read_once_and_old_ones_skipped(self):
        now = 1_797_010_000_000
        jobs = self.root / 'documents'
        jobs.mkdir()
        job(jobs, 'lj-live', now - 1000, id='live', label='Draft mirror ' * 10, session=LANE,
            startedAt=now - H, updatedAt=now - 1000, status='running')
        job(jobs, 'lj-stop', now - H, id='stop', label='', session='tinker:abc12345',
            startedAt=now - 2 * H, updatedAt=now - H, status='stopped')
        job(jobs, 'lj-dead', now - 7 * H, id='dead', session=LANE, startedAt=now - 8 * H,
            updatedAt=now - 7 * H, status='running')
        job(jobs, 'lj-orphan', now - 1000, id='orphan', startedAt=now - H, updatedAt=now, status='done')
        job(jobs, 'lj-old', now - 100 * H, id='old', session=LANE, startedAt=now - 101 * H,
            updatedAt=now - 100 * H, status='done')
        (jobs / 'not-a-job').mkdir()
        reader = LongJobs(jobs, now)
        found = reader(now - 10 * H)
        self.assertEqual(list(found), [LANE])
        by_label = {s['label']: s for s in found[LANE]}
        live = by_label[('Draft mirror ' * 10)[:80]]
        self.assertEqual((live['start'], live['end'], live['status'], live['kind']), (now - H, None, 'running', 'longjob'))
        self.assertEqual((by_label['stop']['end'], by_label['stop']['status']), (now - H, 'cut'))
        self.assertEqual((by_label['dead']['end'], by_label['dead']['status']), (now - 7 * H, 'cut'))
        self.assertEqual(len(reader.read), 4)  # lj-old is older than the range: never opened
        with patch('builtins.open', side_effect=AssertionError('read twice')):
            self.assertEqual(len(reader(now - 10 * H)[LANE]), 3)
        self.assertEqual(len(reader(now - 200 * H)[LANE]), 4)  # a wider range reads only the one it lacked
        self.assertEqual(LongJobs(self.root / 'missing', now)(0), {})

    def test_strands_on_the_lane(self):
        root = self.root
        anatomy = root / 'source.db'
        with sqlite3.connect(anatomy) as source:
            source.execute('CREATE TABLE anatomy_events(id INTEGER PRIMARY KEY, run_id, turn, timestamp_ms, '
                           'duration_ms, stop_reason, model, route, session_key)')
            import time
            now = time.time_ns() // 1_000_000
            rows = [(1, 'p', 1, now - 2 * H, 60_000, 'stop', 'm', None, LANE),
                    (2, 'c', 1, now - H, 60_000, 'stop', 'm', None, CHILD),
                    (3, 'c', 2, now - H + 120_000, 30_000, 'stop', 'm', None, CHILD)]
            source.executemany('INSERT INTO anatomy_events VALUES (?,?,?,?,?,?,?,?,?)', rows)
        jobs = root / 'documents'
        jobs.mkdir()
        job(jobs, 'lj-demo-lane', now, id='demo-lane', label='Draft mirror', session=LANE,
            startedAt=now - 30 * 60_000, updatedAt=now - 60_000, status='done')
        areas = {'fixture': {'root': LANE, 'name': 'Area', 'members': {
            LANE: {'parent': None, 'title': 'Lane', 'paths': []},
            CHILD: {'parent': LANE, 'title': 'Child chat', 'label': 'L-land-ribbons-water', 'paths': []}}}}
        (root / 'areas.json').write_text(json.dumps(areas))
        args = SimpleNamespace(membership=root / 'areas.json', anatomy=anatomy, cache=root / 'store' / 'cache.db',
                               out=root / 'snapshots', recovered=None, boards=None, longjobs=jobs)
        update(args)
        value = json.loads((args.out / 'fixture' / 'all.json').read_text())
        lanes = {entry['id']: entry for entry in value['lanes']}
        strands = lanes[LANE]['strands']
        self.assertEqual([(s['kind'], s['label'], s['status']) for s in strands],
                         [('subagent', 'L-land-ribbons-water', 'done'), ('longjob', 'Draft mirror', 'done')])
        self.assertEqual((strands[0]['start'], strands[0]['end']), (now - H, now - H + 150_000))
        self.assertTrue(all(s['domain'] == lanes[LANE]['domain'] for s in strands))
        self.assertNotIn('strands', lanes[CHILD])
        week = json.loads((args.out / 'fixture' / 'week.json').read_text())
        self.assertEqual(len({e['id']: e for e in week['lanes']}[LANE]['strands']), 2)

    def test_subagent_strand_timed_by_its_run_record(self):
        now = 100 * H
        entry = {'id': CHILD, 'title': 'Child chat', 'segments': []}  # running: anatomy has no row yet
        running = subagent_strand(entry, 'L-land-ribbons-water', {'start': now - H, 'end': None, 'status': None,
                                                                  'timeoutMs': 5400_000}, now)
        self.assertEqual((running['start'], running['end'], running['status']), (now - H, None, 'running'))
        stale = subagent_strand(entry, None, {'start': now - 3 * H, 'end': None, 'timeoutMs': 5400_000}, now)
        self.assertEqual((stale['end'], stale['status']), (now - 3 * H + 5400_000, 'cut'))
        done = subagent_strand(entry, None, {'start': now - 2 * H, 'end': now - H, 'status': 'ok'}, now)
        self.assertEqual((done['end'], done['status']), (now - H, 'done'))
        failed = subagent_strand(entry, None, {'start': now - 2 * H, 'end': now - H, 'status': 'error'}, now)
        self.assertEqual(failed['status'], 'failed')
        self.assertIsNone(subagent_strand(entry, None, None, now))  # no record at all: nothing drawn

    def test_members_resolve_a_run_through_its_chat(self):
        state = self.root / '.openclaw'
        sessions = state / 'agents' / 'main' / 'sessions'
        sessions.mkdir(parents=True)
        (state / 'data').mkdir()
        book = {'areas': [{'id': 'fixture', 'name': 'Area'}], 'roots': {'fixture': 'tinker:root0000'},
                'chats': {'tinker:abc12345': 'fixture'}}
        (state / 'data' / 'tinker-ui-state.json').write_text(json.dumps({'choices': {'areas:book': json.dumps(book)}}))
        (state / 'subagents').mkdir()
        (state / 'subagents' / 'runs.json').write_text(json.dumps({'runs': {'r1': {
            'childSessionKey': CHILD, 'requesterSessionKey': 'agent:main:orchestrator',
            'chatSessionKey': LANE, 'label': 'L-land-ribbons-water',
            'startedAt': 5, 'runTimeoutSeconds': 60}}}))
        (sessions / 'sessions.json').write_text('{}')
        with patch.object(gantt_area_members, 'SESSIONS', sessions), \
                patch.object(gantt_area_members, 'CC_LOGS', self.root / 'none'):
            members = gantt_area_members.membership(state)['fixture']['members']
        self.assertEqual(members[CHILD]['parent'], LANE)
        self.assertEqual(members[CHILD]['label'], 'L-land-ribbons-water')
        self.assertEqual(members[CHILD]['run'], {'start': 5, 'end': None, 'status': None, 'timeoutMs': 60_000})


if __name__ == '__main__':
    unittest.main()
