import json
from datetime import datetime
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from gantt_area_update import update


class IncrementalTest(unittest.TestCase):
    def test_seed_append_pause_resume_and_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            args = SimpleNamespace(membership=root/'areas.json', anatomy=root/'source.db',
                                   cache=root/'store'/'cache.db', out=root/'snapshots',
                                   seed=root/'extract', recovered=None, boards=None)
            chat = root/'chat.jsonl'
            archived = root/'archive.jsonl'
            member = {'parent': None, 'title': 'Synthetic', 'paths': [str(chat)]}
            areas = {'fixture': {'root': 'chat', 'name': 'Fixture', 'members': {'chat': member}}}
            args.membership.write_text(json.dumps(areas))
            args.seed.mkdir()
            stamp = '2025-01-02T03:04:05+00:00'
            at = int(datetime.fromisoformat(stamp).timestamp() * 1000)
            prompt = (json.dumps({'type': 'message', 'id': 'user', 'timestamp': stamp,
                                 'message': {'role': 'user', 'content': 'Fixture ask'}})+'\n').encode()
            reply = (json.dumps({'type': 'message', 'id': 'reply', 'timestamp': stamp,
                                'message': {'role': 'assistant', 'stopReason': 'stop',
                                            'content': '<strong>Built the fixture</strong>'}})+'\n').encode()
            chat.write_bytes(prompt)
            (args.seed/'fixture.records.jsonl').write_text(json.dumps(
                ['message', 'chat', str(chat), 'user', stamp, 'user', None, None, None])+'\n')
            with sqlite3.connect(args.anatomy) as source:
                source.execute('CREATE TABLE anatomy_events(id INTEGER PRIMARY KEY, run_id, turn, timestamp_ms, '
                               'duration_ms, stop_reason, model, route, session_key)')
                source.execute('INSERT INTO anatomy_events VALUES (1, ?, 1, ?, NULL, NULL, ?, NULL, ?)',
                               ('synthetic-run', at, 'test-model', 'chat'))
                source.commit()
                self.assertEqual(update(args), (len(prompt), 1))
                with chat.open('ab') as stream:
                    stream.write(reply[:-1])
                with patch('gantt_area_update.lane', side_effect=AssertionError('unchanged lane reprojected')):
                    self.assertEqual(update(args), (0, 0))
                chat.rename(archived)
                chat.write_bytes(b'')
                member['paths'].append(str(archived))
                args.membership.write_text(json.dumps(areas))
                with archived.open('ab') as stream:
                    stream.write(b'\n')
                source.execute('UPDATE anatomy_events SET duration_ms=20 WHERE id=1')
                source.commit()
                self.assertEqual(update(args), (len(reply), 1))
                self.assertEqual(update(args), (0, 0))
            all_path = args.out/'fixture'/'all.json'
            value = json.loads(all_path.read_text())
            self.assertEqual(all_path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(value['lanes'][0]['asks']), 1)
            self.assertEqual(len(value['lanes'][0]['segments']), 1)
            self.assertEqual(value['lanes'][0]['segments'][0]['summary'], 'Built the fixture')
            self.assertEqual(value['lanes'][0]['segments'][0]['summarySource'], 'record')
            self.assertEqual(value['lanes'][0]['asks'][0]['state'], 'done')
            self.assertNotIn(str(root), all_path.read_text())


if __name__ == '__main__':
    unittest.main()
