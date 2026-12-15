import json
from pathlib import Path
import sqlite3
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from gantt_area_context import session_hash
from gantt_area_update import update

SALT = bytes(range(32))
NOW = time.time_ns() // 1_000_000


def row(db, rid, at, name, key, label, n=(None, None, None, None), fields=None):
    db.execute('INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
               (rid, at, name, 'span', 'boot', key and session_hash(SALT, key), 'tinker', 'run-secret', None, label,
                None, *n, json.dumps(fields) if fields is not None else None))


class ContextEventsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.root = root
        self.members = {'chat-a': {'parent': None, 'title': 'A', 'paths': []},
                        'chat-b': {'parent': None, 'title': 'B', 'paths': []}}
        self.areas = {'fixture': {'root': 'chat-a', 'name': 'Fixture', 'members': self.members}}
        self.args = SimpleNamespace(membership=root/'areas.json', anatomy=root/'anatomy.db', cache=root/'store'/'cache.db',
                                    out=root/'out', seed=None, recovered=None, boards=None,
                                    events=root/'events.sqlite', salt=root/'events.salt')
        self.args.membership.write_text(json.dumps(self.areas))
        self.args.salt.write_bytes(SALT)
        with sqlite3.connect(self.args.anatomy) as db:
            db.execute('CREATE TABLE anatomy_events(id INTEGER PRIMARY KEY, run_id, turn, timestamp_ms, '
                       'duration_ms, stop_reason, model, route, session_key)')
        self.events = sqlite3.connect(self.args.events)
        self.events.execute('CREATE TABLE events (id INTEGER PRIMARY KEY, ts_ms INTEGER NOT NULL, name TEXT NOT NULL, '
                            'kind TEXT NOT NULL, boot_id TEXT NOT NULL, session_hash TEXT, session_kind TEXT, run_id TEXT, '
                            'worker_id TEXT, label TEXT, dur_ms REAL, n1 REAL, n2 REAL, n3 REAL, n4 REAL, fields TEXT)')
        cli = {'trigger': 'cli-internal', 'lane': 'cc-bridge', 'provenance': 'exact', 'reason': 'auto',
               'shed_tool_results': 9000, 'shed_conversation': 4000, 'shed_injected': 2000, 'shed_tool_result_count': 12, 'kept_system': 3000,
               'shed_provenance': 'estimated', 'recoverable': 'transcript', 'note': 'private words /home/x/file.txt'}
        old = NOW - 10 * 86400_000
        row(self.events, 1, old, 'compaction.run', 'chat-a', 'completed', (100000, 20000, 80000, None),
            {'trigger': 'pi-auto', 'lane': 'embedded', 'provenance': 'estimated'})
        row(self.events, 2, NOW - 60_000, 'compaction.run', 'chat-a', 'completed', (300000, 30000, 270000, None), cli)
        row(self.events, 3, NOW - 60_000, 'compaction.run', 'chat-a', 'completed', (300000, 30000, 270000, None), cli)
        row(self.events, 4, NOW - 50_000, 'compaction.run', 'chat-a', 'incomplete', (300000, None, None, None), cli)
        row(self.events, 5, NOW - 40_000, 'context.evict', 'chat-b', 'tool-evict', (4, 2500, 50000, 47500),
            {'trimmed': 1, 'cleared': 3, 'reason': 'cache-cold', 'lane': 'embedded', 'provenance': 'estimated',
             'recoverable': 'transcript'})
        row(self.events, 6, NOW - 30_000, 'compaction.run', 'someone-else', 'completed', (1, 1, 0, None), {})
        row(self.events, 7, NOW - 20_000, 'compaction.run', 'chat-b', 'completed', (None, None, None, None),
            {'trigger': 'made-up words'})
        row(self.events, 8, NOW - 10_000, 'tool.call', 'chat-a', 'ok', (1, 2, 3, 4), {})
        row(self.events, 10, NOW - 10_000, 'context.evict', 'chat-b', 'incomplete', (0, 0, 0, 0), {})
        self.events.commit()

    def tearDown(self):
        self.events.close()
        self.tmp.cleanup()

    def snapshot(self, preset='all'):
        value = json.loads((self.args.out/'fixture'/f'{preset}.json').read_text())
        return {lane['id']: lane.get('contextEvents') for lane in value['lanes']}, value

    def test_events_projection_presets_privacy_reload(self):
        update(self.args)
        lanes, value = self.snapshot()
        a, b = lanes['chat-a'], lanes['chat-b']
        self.assertEqual([e['action'] for e in a], ['compaction', 'compaction', 'compaction'])
        self.assertEqual(a[0], {'at': NOW - 10 * 86400_000, 'action': 'compaction', 'reason': 'pi-auto',
                                'before': 100000, 'after': 20000, 'beforeScope': None, 'afterScope': None,
                                'freed': None, 'unit': 'tokens', 'estimated': True,
                                'kept': {}, 'removed': {}, 'recoverable': None})
        self.assertEqual(a[1], a[2])  # two source rows, same time and values: still two events
        self.assertEqual(a[1]['reason'], 'auto')  # reason auto, trigger cli-internal: still the CLI's scopes
        self.assertEqual((a[1]['before'], a[1]['after'], a[1]['beforeScope'], a[1]['afterScope'], a[1]['freed']),
                         (300000, 30000, 'prompt', 'messages', None))
        self.assertFalse(a[1]['estimated'])
        self.assertEqual(a[1]['removed'], {'toolResults': 12, 'toolResultTokens': 9000, 'conversationTokens': 4000,
                                            'injectedTokens': 2000})
        self.assertEqual(a[1]['kept'], {'systemTokens': 3000})
        self.assertTrue(a[1]['recoverable'])
        self.assertEqual(b[0], {'at': NOW - 40_000, 'action': 'eviction', 'reason': 'cache-cold', 'before': 50000,
                                'after': 47500, 'beforeScope': 'messages', 'afterScope': 'messages', 'freed': 2500, 'unit': 'tokens', 'estimated': True, 'kept': {},
                                'removed': {'toolResults': 4, 'trimmed': 1, 'cleared': 3, 'tokens': 2500},
                                'recoverable': True})
        # Unknown figures stay unknown, an unknown reason word is dropped.
        self.assertEqual(b[1], {'at': NOW - 20_000, 'action': 'compaction', 'reason': None, 'before': None,
                                'after': None, 'beforeScope': None, 'afterScope': None, 'freed': None, 'unit': 'tokens', 'estimated': None, 'kept': {}, 'removed': {},
                                'recoverable': None})
        text = (self.args.out/'fixture'/'all.json').read_text()
        for secret in ('private words', '/home/x', 'run-secret', session_hash(SALT, 'chat-a'), 'boot', 'cc-bridge'):
            self.assertNotIn(secret, text)
        week, _ = self.snapshot('week')
        self.assertEqual(len(week['chat-a']), 2)  # the ten-day-old compaction is outside the week
        # Reload: nothing new, nothing projected again, the same history served.
        with patch('gantt_area_update.lane', side_effect=AssertionError('unchanged lane reprojected')):
            update(self.args)
        self.assertEqual(self.snapshot()[0], lanes)
        # A new event re-projects only its lane.
        row(self.events, 11, NOW - 5_000, 'context.evict', 'chat-a', 'tool-evict', (1, 10, 20, 10),
            {'reason': 'cache-cold', 'provenance': 'estimated'})
        self.events.commit()
        update(self.args)
        self.assertEqual(len(self.snapshot()[0]['chat-a']), 4)
        self.assertEqual(len(self.snapshot()[0]['chat-b']), 2)

    def test_old_warm_cache_and_late_lane(self):
        self.members.pop('chat-b')
        self.args.membership.write_text(json.dumps(self.areas))
        update(self.args)
        self.assertNotIn('chat-b', self.snapshot()[0])
        # A version-4 projection (written before this feature) is projected again, not served stale.
        with sqlite3.connect(self.args.cache) as db:
            body, metadata = db.execute("SELECT body, metadata FROM projections WHERE lane='chat-a'").fetchone()
            entry, gaps = json.loads(body)
            entry.pop('contextEvents')
            meta = json.loads(metadata)
            meta[0] = '4'
            db.execute("UPDATE projections SET body=?, metadata=? WHERE lane='chat-a'",
                       (json.dumps([entry, gaps]), json.dumps(meta)))
        update(self.args)
        self.assertEqual(len(self.snapshot()[0]['chat-a']), 3)
        # A lane that joins later gets its earlier events once (backfill below the saved high id).
        self.members['chat-b'] = {'parent': None, 'title': 'B', 'paths': []}
        self.args.membership.write_text(json.dumps(self.areas))
        update(self.args)
        self.assertEqual([e['action'] for e in self.snapshot()[0]['chat-b']], ['eviction', 'compaction'])

    def test_old_shape_cache_refreshed_once(self):
        update(self.args)
        lanes, _ = self.snapshot()
        # A cache written by the first shape: items without scopes, compaction freed = before minus after.
        with sqlite3.connect(self.args.cache) as db:
            for rid, body in db.execute("SELECT id, body FROM records WHERE kind='context'").fetchall():
                record = json.loads(body)
                item = record[5]
                item.pop('beforeScope'), item.pop('afterScope')
                item.get('removed', {}).pop('injectedTokens', None)
                if item['action'] == 'compaction' and item['before'] is not None:
                    item['freed'] = item['before'] - item['after']
                db.execute("UPDATE records SET body=? WHERE kind='context' AND id=?", (json.dumps(record), rid))
            db.execute("DELETE FROM settings WHERE key='context_shape'")
            db.execute("UPDATE projections SET metadata='stale'")
            count = db.execute("SELECT COUNT(*) FROM records WHERE kind='context'").fetchone()[0]
        update(self.args)
        self.assertEqual(self.snapshot()[0], lanes)
        with sqlite3.connect(self.args.cache) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM records WHERE kind='context'").fetchone()[0], count)
            self.assertEqual(db.execute("SELECT value FROM settings WHERE key='context_shape'").fetchone()[0], '2')
        # Done once: the next pass rewrites nothing and projects nothing again.
        with patch('gantt_area_update.lane', side_effect=AssertionError('refresh ran twice')):
            update(self.args)
        self.assertEqual(self.snapshot()[0], lanes)

    def test_absent_source(self):
        self.args.events = self.root/'missing.sqlite'
        update(self.args)
        lanes, _ = self.snapshot()
        self.assertEqual(lanes, {'chat-a': None, 'chat-b': None})


if __name__ == '__main__':
    unittest.main()
