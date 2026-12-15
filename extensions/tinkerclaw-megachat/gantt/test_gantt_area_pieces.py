"""Synthetic records only: pieces for turns no timed run covers (contract field 2), and asks[].domain (field 1)."""
from datetime import datetime, timezone
import unittest

from gantt_area_feed import lane

T0 = 1_797_000_000_000
INFO = {'title': 'Synthetic ticket', 'parent': None, 'state': 'open'}


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()


def ask(mid, at, text='Do the thing'):
    return ['message', 'chat', None, mid, iso(at), 'user', None, None, None, text, 'owner', None]


def reply(mid, at, reason='toolUse', said=None, model='claude-opus-5-5'):
    return ['message', 'chat', None, mid, iso(at), 'assistant', model, reason, said]


def run(rid, at, duration):
    return ['anatomy', 'chat', rid, f'run-{rid}', 1, at, duration, 'stop', 'm', None]


class MissingBarsTest(unittest.TestCase):
    def pieces(self, rows, now, domains=None):
        entry, _ = lane('chat', INFO, 'root', rows, domains, now)
        return entry, [s for s in entry['segments'] if s.get('evidence') == 'transcript']

    def test_running_now(self):
        rows = [ask('u1', T0), reply('a1', T0 + 60_000), reply('a2', T0 + 120_000, said='Working on it')]
        entry, pieces = self.pieces(rows, T0 + 180_000)
        self.assertEqual(len(pieces), 1)
        piece = pieces[0]
        self.assertEqual((piece['start'], piece['end'], piece['status']), (T0, None, 'running'))
        self.assertEqual(piece['model'], 'claude-opus-5-5')
        self.assertEqual(piece['summary'], 'Working on it')
        self.assertEqual(entry['state'], 'running')
        self.assertEqual(entry['asks'][0]['state'], 'open')

    def test_old_without_final_reply_is_cut(self):
        rows = [ask('u1', T0), reply('a1', T0 + 60_000)]
        _, pieces = self.pieces(rows, T0 + 7 * 3600_000)
        self.assertEqual((pieces[0]['end'], pieces[0]['status']), (T0 + 60_000, 'cut'))

    def test_cut_by_a_later_ask(self):
        rows = [ask('u1', T0), reply('a1', T0 + 60_000), reply('a2', T0 + 90_000),
                ask('u2', T0 + 600_000, 'Again please')]
        _, pieces = self.pieces(rows, T0 + 700_000)
        self.assertEqual(len(pieces), 1)  # the second ask has no reply yet: no piece
        self.assertEqual((pieces[0]['start'], pieces[0]['end'], pieces[0]['status']), (T0, T0 + 90_000, 'cut'))

    def test_done_with_a_final_reply(self):
        rows = [ask('u1', T0), reply('a1', T0 + 60_000),
                reply('a2', T0 + 300_000, reason='end_turn', said='Built the fixture'),
                ask('u2', T0 + 900_000)]
        entry, pieces = self.pieces(rows, T0 + 1_000_000)
        self.assertEqual((pieces[0]['end'], pieces[0]['status']), (T0 + 300_000, 'done'))
        self.assertEqual(pieces[0]['summary'], 'Built the fixture')
        self.assertEqual(entry['asks'][0]['state'], 'done')
        self.assertEqual(entry['asks'][0]['end'], T0 + 300_000)

    def test_covered_by_a_timed_run_adds_nothing(self):
        rows = [ask('u1', T0), reply('a1', T0 + 60_000, reason='stop', said='Done'), run(1, T0 + 500, 70_000),
                ask('u2', T0 + 600_000), reply('a2', T0 + 660_000)]
        entry, pieces = self.pieces(rows, T0 + 700_000)
        self.assertEqual(len(entry['segments']), 2)
        timed = [s for s in entry['segments'] if 'evidence' not in s]
        self.assertEqual(len(timed), 1)
        self.assertEqual([p['ask'] for p in pieces], [entry['asks'][1]['id']])  # only the uncovered ask
        self.assertEqual([s['start'] for s in entry['segments']], [T0 + 500, T0 + 600_000])

    def test_ask_domain(self):
        rows = [ask('u1', T0), ask('u2', T0 + 60_000)]
        first, _ = lane('chat', INFO, 'root', rows, None, T0 + 120_000)
        ask_id = first['asks'][1]['id']
        domains = {'domains': [{'id': 'charts', 'keywords': ['ticket']}], 'asks': {ask_id: 'ops'}}
        entry, _ = lane('chat', INFO, 'root', rows, domains, T0 + 120_000)
        self.assertEqual([a['domain'] for a in entry['asks']], ['charts', 'ops'])
        self.assertEqual([a['domain'] for a in first['asks']], [None, None])


if __name__ == '__main__':
    unittest.main()
