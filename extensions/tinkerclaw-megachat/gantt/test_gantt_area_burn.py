import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from gantt_area_burn import burn_lanes
from gantt_area_feed import snapshots

AREAS = {'tinkerclaw', 'business'}


def lane_files(root, lane, jobs, state, log=''):
    (root / lane).mkdir(parents=True)
    (root / lane / 'jobs.json').write_text(json.dumps({'key': {}, 'jobs': jobs}))
    (root / lane / 'state.json').write_text(json.dumps({'jobs': state}))
    (root / lane / 'lane.log').write_text(log)


def burner_files(home, queue, rows, briefs):
    (home / 'briefs').mkdir(parents=True)
    (home / 'queue.jsonl').write_text('\n'.join(['# superseded: {"id": "old"}'] + [json.dumps(q) for q in queue]) + '\n')
    (home / 'config.json').write_text(json.dumps({'seats': [{'id': 'seat-a'}]}))
    with sqlite3.connect(home / 'state.db') as db:
        db.execute('CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL)')
        db.executemany('INSERT INTO jobs VALUES (?, ?)', rows)
    for job_id, brief in briefs.items():
        (home / 'briefs' / f'{job_id}.json').write_text(json.dumps(brief))


def job(job_id, repo, kind='review', targets=('a/x.py',)):
    return {'id': job_id, 'kind': kind, 'repo': f'/r/{repo}', 'targets': list(targets)}


class BurnQueueTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        lanes, burner = self.root / 'lanes', self.root / 'burner'
        lane_files(lanes, 'gpt', [job('review-tc-one-0000aaaa', 'tinkerclaw'), job('review-tc-two-0000bbbb', 'tinkerclaw'),
                                  job('review-biz-pay-0000cccc', 'the-business'), job('review-tc-done-0000dddd', 'tinkerclaw')],
                   {'review-tc-done-0000dddd': {'status': 'ok', 'tries': 1}},
                   '06:10 gpt starts review-tc-one-0000aaaa | window 0 %\n')
        lane_files(lanes, 'grok', [job('doc-auth-1-0000eeee', 'tinkerclaw', 'doccheck'), job('tests-x-0000ffff', 'tinkerclaw', 'tests'),
                                   job('grokreview-tc-y-00001111', 'elsewhere')],
                   {'doc-auth-1-0000eeee': {'status': 'bad', 'tries': 1}, 'tests-x-0000ffff': {'status': 'bad', 'tries': 2}})
        verify = ['python3', 'verify_report.py', 'cites', '--root', '/r/tinkerclaw', 'report.md']
        burner_files(burner, [{'id': 'c-new', 'agents': 1, 'verify': verify}, {'id': 'c-run', 'verify': verify},
                              {'id': 'c-done'}, {'id': 'c-queued'}],
                     [('c-run', 'running'), ('c-done', 'done'), ('c-queued', 'queued')],
                     {'c-new': {'prompt': '# Job: deep security review of Security review: the door\n\nRepo root: x',
                                'model': 'm-1', 'effort': 'max'}})
        self.lanes, self.burner = lanes, burner

    def tearDown(self):
        self.tmp.cleanup()

    def read(self, active=lambda lane: False):
        return burn_lanes(AREAS, self.lanes, self.burner, active)

    def test_ready_jobs_by_area_and_source(self):
        out = self.read()
        tc = {lane['id']: [p['ref'] for p in lane['pending']] for lane in out['tinkerclaw']}
        self.assertEqual(tc['burn:gpt'], ['review-tc-one-0000aaaa', 'review-tc-two-0000bbbb'])
        # bad with one try is retried; bad with two tries is finished; an unknown repository falls back.
        self.assertEqual(tc['burn:grok'], ['doc-auth-1-0000eeee', 'grokreview-tc-y-00001111'])
        # no row and a 'queued' row are ready; running and done are not; no --root falls back.
        self.assertEqual(tc['burn:claude'], ['c-new', 'c-queued'])
        self.assertEqual([[p['ref'] for p in l['pending']] for l in out['business']], [['review-biz-pay-0000cccc']])

    def test_items_hold_no_invented_dates_or_durations(self):
        for lanes in self.read().values():
            for lane in lanes:
                self.assertEqual((lane['kind'], lane['source'], lane['segments'], lane['asks']), ('ticket', 'burn-queue', [], []))
                for p in lane['pending']:
                    self.assertEqual((p['kind'], p['schedule'], p['estimateMs'], p['startAt'], p['endAt'], p['notBeforeAt']),
                                     ('planned', 'unscheduled', None, None, None, None))

    def test_titles_and_details(self):
        tc = {l['id']: l for l in self.read()['tinkerclaw']}
        self.assertEqual(tc['burn:claude']['title'], '🔥 Claude burner queue · 2 ready')
        claude = tc['burn:claude']['pending'][0]
        self.assertEqual(claude['title'], 'Security review: the door')
        self.assertEqual(claude['detail'], 'Claude burner, seat seat-a · m-1 max · 1 agent(s)')
        gpt = tc['burn:gpt']['pending'][0]
        self.assertEqual(gpt['title'], 'Code review: one')
        self.assertIn('gpt-6.2-sol', gpt['detail'])
        self.assertIn('retry 2 after bad', tc['burn:grok']['pending'][0]['detail'])

    def test_the_job_a_working_tick_runs_is_not_ready(self):
        gpt = {l['id']: l for l in self.read(active=lambda lane: lane == 'gpt')['tinkerclaw']}['burn:gpt']
        self.assertEqual([p['ref'] for p in gpt['pending']], ['review-tc-two-0000bbbb'])

    def test_an_ended_job_is_not_running(self):
        (self.lanes / 'gpt' / 'lane.log').write_text('06:10 gpt starts review-tc-one-0000aaaa | w\n06:20 gpt ends review-tc-one-0000aaaa bad | x\n')
        gpt = {l['id']: l for l in self.read(active=lambda lane: True)['tinkerclaw']}['burn:gpt']
        self.assertIn('review-tc-one-0000aaaa', [p['ref'] for p in gpt['pending']])

    def test_empty_or_unreadable_source_draws_nothing(self):
        (self.lanes / 'grok' / 'jobs.json').write_text('{"jobs": []}')
        (self.burner / 'state.db').unlink()
        ids = {l['id'] for l in self.read()['tinkerclaw']}
        self.assertEqual(ids, {'burn:gpt'})

    def test_existing_rows_are_unchanged(self):
        area = {'name': 'Fixture', 'root': 'chat', 'members': {'chat': {'parent': None, 'title': 'Chat'}}}
        entry = {'id': 'chat', 'kind': 'trunk', 'title': 'Chat', 'state': 'idle', 'domain': None, 'firstAt': 1000,
                 'lastAt': 2000, 'asks': [], 'segments': [{'id': 's', 'ask': 'a', 'start': 1000, 'end': 2000, 'status': 'done',
                                                            'domain': None, 'summary': '', 'summarySource': 'none'}], 'pending': []}
        plans = {'chat': [{'kind': 'planned', 'title': 'Plan', 'detail': '', 'estimateMs': 60000, 'need': None}]}
        results = []
        for extra in ((), self.read()['tinkerclaw']):
            out = self.root / ('out%d' % len(results))
            out.mkdir(mode=0o700)
            snapshots('fx', area, None, out, 5000, plans, None, {}, lambda *a: (json.loads(json.dumps(entry)), []), None, extra)
            results.append(json.loads((out / 'fx' / 'all.json').read_text()))
        before, after = results
        self.assertEqual(after['lanes'][:1], before['lanes'])
        self.assertEqual([l['id'] for l in after['lanes'][1:]], ['burn:gpt', 'burn:grok', 'burn:claude'])
        self.assertEqual(after['links'], before['links'])
        self.assertEqual(after['totals']['pending'], before['totals']['pending'] + 6)


if __name__ == '__main__':
    unittest.main()
