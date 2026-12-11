"""Synthetic transcripts only: cues must come from recorded results, never from attempts."""
import json
from datetime import datetime
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest

from gantt_area_update import prompt, update

STAMP = '2025-01-02T03:04:05+00:00'
AT = int(datetime.fromisoformat(STAMP).timestamp() * 1000)


def line(entry):
    return json.dumps(entry) + '\n'


def msg(mid, role, content, **extra):
    return line({'type': 'message', 'id': mid, 'timestamp': STAMP,
                 'message': dict({'role': role, 'content': content}, **extra)})


class CueTest(unittest.TestCase):
    def test_prompt_wrappers(self):
        self.assertEqual(prompt('[Fri 2026-12-11 10:44 GMT+1] Fix the chart', ['Area']), ('Fix the chart', 'owner'))
        self.assertEqual(prompt('[Fri 2026-12-11 10:44 GMT+1] ⟦AGENT:🦞 Area⟧ Rebuild the page\nmore', ['Area']),
                         ('Rebuild the page', 'butler'))
        self.assertEqual(prompt('[Fri 2026-12-11 10:44 GMT+1] [System] The gateway restarted', ['Area'])[1], 'system')
        self.assertEqual(prompt('## Retrieved Memory Context\nA completed subagent task is ready', ['Area'])[1], 'agent')

    def test_cues_need_a_recorded_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            chat, cc = root / 'chat.jsonl', root / 'cc.jsonl'
            chat.write_text(
                msg('u1', 'user', '[Fri 2026-12-11 10:44 GMT+1] Ship it')
                + msg('a1', 'assistant', [
                    {'type': 'toolCall', 'id': 'c1', 'name': 'exec', 'arguments': {'command': 'git commit -q -m "Fix the bars"'}},
                    {'type': 'toolCall', 'id': 'c2', 'name': 'exec', 'arguments': {'command': 'git commit -m "Broken"'}},
                    {'type': 'toolCall', 'id': 'c3', 'name': 'exec', 'arguments': {'command': 'python3 tinker_rebuild.py status'}},
                    {'type': 'toolCall', 'id': 'c4', 'name': 'exec', 'arguments': {'command': 'python3 tinker_rebuild.py frontend'}},
                  ], stopReason='toolUse')
                + msg('r1', 'toolResult', [{'type': 'text', 'text': ''}], toolCallId='c1', isError=False)
                + msg('r2', 'toolResult', [{'type': 'text', 'text': 'nothing to commit'}], toolCallId='c2', isError=True)
                + msg('r3', 'toolResult', [{'type': 'text', 'text': '✅ Live on screen: 1/1'}], toolCallId='c3', isError=False)
                + msg('r4', 'toolResult', [{'type': 'text', 'text': '✅ frontend rebuild done in 9s'}], toolCallId='c4', isError=False)
                + msg('a2', 'assistant', '**Jarvis:** *Shipped, sir.*\n![Chart](/tinker/diagrams/x-chat.png)', stopReason='stop'))
            cc.write_text(
                line({'type': 'assistant', 'timestamp': STAMP, 'message': {'content': [
                    {'type': 'tool_use', 'id': 'toolu_1', 'name': 'Bash',
                     'input': {'command': 'bash merge-to-develop.sh ~/src/x feat/y'}}]}})
                + line({'type': 'user', 'timestamp': STAMP, 'message': {'content': [
                    {'type': 'tool_result', 'tool_use_id': 'toolu_1', 'content': 'merged into develop: abcdef123456 (feat/y)'}]}}))
            areas = {'fixture': {'root': 'chat', 'name': 'Area', 'members': {
                'chat': {'parent': None, 'title': 'Synthetic', 'paths': [str(chat)], 'ccPaths': [str(cc)]}}}}
            (root / 'areas.json').write_text(json.dumps(areas))
            args = SimpleNamespace(membership=root / 'areas.json', anatomy=root / 'source.db',
                                   cache=root / 'store' / 'cache.db', out=root / 'snapshots',
                                   recovered=None, boards=None)
            with sqlite3.connect(args.anatomy) as source:
                source.execute('CREATE TABLE anatomy_events(id INTEGER PRIMARY KEY, run_id, turn, timestamp_ms, '
                               'duration_ms, stop_reason, model, route, session_key)')
                source.execute('INSERT INTO anatomy_events VALUES (1, ?, 1, ?, 60000, NULL, ?, NULL, ?)',
                               ('run', AT - 1000, 'test-model', 'chat'))
                source.commit()
                update(args)
            value = json.loads((args.out / 'fixture' / 'all.json').read_text())
            piece = value['lanes'][0]['segments'][0]
            self.assertEqual(piece['summary'], 'Shipped.')
            self.assertEqual(value['lanes'][0]['asks'][0]['text'], 'Ship it')
            self.assertEqual(sorted((c['kind'], c['label']) for c in piece['cues']),
                             [('commit', 'Fix the bars'), ('deploy', 'Page rebuilt: live'),
                              ('merge', 'Merged feat/y into develop')])
            self.assertEqual([p['url'] for p in piece['pictures']], ['/tinker/diagrams/x-chat.png'])


if __name__ == '__main__':
    unittest.main()
