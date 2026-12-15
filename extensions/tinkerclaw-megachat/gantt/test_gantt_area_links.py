"""Synthetic transcripts only: a report link carries its title; a dispatch link has no reason (none is recorded)."""
import json
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest

from gantt_area_update import update

ROOT, TICKET = 'agent:main:tinker:root0001', 'agent:main:tinker:tick0002'


def msg(mid, stamp, role, content, **extra):
    return json.dumps({'type': 'message', 'id': mid, 'timestamp': stamp,
                       'message': dict({'role': role, 'content': content}, **extra)}) + '\n'


class LinkTest(unittest.TestCase):
    def test_report_title_and_no_reason(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            root_chat, ticket_chat = root / 'root.jsonl', root / 'ticket.jsonl'
            root_chat.write_text(
                msg('u1', '2026-12-11T10:00:00+00:00', 'user', '[Fri 2026-12-11 11:00 GMT+1] Fix the chart')
                + msg('u2', '2026-12-11T10:30:00+00:00', 'user',
                      f'[Fri 2026-12-11 11:30 GMT+1] ⟦AGENT:⏰ Chart ticket⟧ turn finished\n⟦FROM⟧ {TICKET}\n⟦TASK⟧ Fix the chart')
                + msg('a1', '2026-12-11T10:31:00+00:00', 'assistant', [{'type': 'text', 'text': 'Reading it.'}],
                      stopReason='toolUse')
                + msg('a2', '2026-12-11T10:32:00+00:00', 'assistant',
                      '## **Chart** fixed: [bars](http://x) are back\n\nDetails follow.', stopReason='stop'))
            ticket_chat.write_text(
                msg('t1', '2026-12-11T10:01:00+00:00', 'user',
                    '[Fri 2026-12-11 11:01 GMT+1] ⟦AGENT:🦞 Area⟧ Fix the chart\nThe bars are gone.'))
            areas = {'fixture': {'root': ROOT, 'name': 'Area', 'members': {
                ROOT: {'parent': None, 'title': 'Mega', 'paths': [str(root_chat)]},
                TICKET: {'parent': None, 'title': 'Chart ticket', 'paths': [str(ticket_chat)]}}}}
            (root / 'areas.json').write_text(json.dumps(areas))
            args = SimpleNamespace(membership=root / 'areas.json', anatomy=root / 'source.db',
                                   cache=root / 'store' / 'cache.db', out=root / 'snapshots', recovered=None, boards=None)
            with sqlite3.connect(args.anatomy) as source:
                source.execute('CREATE TABLE anatomy_events(id INTEGER PRIMARY KEY, run_id, turn, timestamp_ms, '
                               'duration_ms, stop_reason, model, route, session_key)')
            size = root_chat.stat().st_size + ticket_chat.stat().st_size
            self.assertEqual(update(args)[0], size)
            self.assertEqual(update(args)[0], 0)
            with sqlite3.connect(args.cache) as db:  # an older cache: the chat transcripts are read once again
                db.execute("UPDATE settings SET value='1' WHERE key='messages'")
            self.assertEqual(update(args)[0], size)
            self.assertEqual(update(args)[0], 0)
            value = json.loads((args.out / 'fixture' / 'all.json').read_text())
            links = {link['kind']: link for link in value['links']}
            self.assertEqual(links['report']['title'], 'Chart fixed: bars are back')
            self.assertNotIn('title', links['dispatch'])
            self.assertNotIn('reason', links['dispatch'])
            self.assertNotIn('reportTitle', json.dumps(value))


if __name__ == '__main__':
    unittest.main()
