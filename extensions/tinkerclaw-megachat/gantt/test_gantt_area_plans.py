import json
from pathlib import Path
import tempfile
import unittest

from gantt_area_plans import board_plans, pending_items


class BoardPlansTest(unittest.TestCase):
    def test_explicit_times_not_projection(self):
        rows = list(pending_items({'phases': [{'status': 'planned', 'label': 'Phase', 'tasks': [
            {'label': 'Draft', 'est_minutes': 30},
            {'label': 'Review', 'start': '2030-01-02T03:04:05Z', 'est_hours': 2},
            {'label': 'Launch', 'not_before': '2030-01-03T03:04:05Z'},
            {'label': 'Finished', 'segments': [['2029-01-01', '2029-01-02']]},
        ]}]}))
        draft, review, launch = rows
        self.assertEqual((draft['schedule'], draft['startAt'], draft['estimateMs']), ('unscheduled', None, 1800000))
        self.assertEqual((review['schedule'], review['startAt'], review['endAt']), ('dated', 1893553445000, None))
        self.assertEqual((launch['schedule'], launch['startAt'], launch['notBeforeAt']), ('unscheduled', None, 1893639845000))

    def test_absence_unavailability_and_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            index = Path(tmp) / 'boards.json'
            ready = Path(tmp) / 'present.json'
            ready.write_text(json.dumps({'phases': [{'label': 'Finished', 'status': 'done'}]}))
            index.write_text(json.dumps({'boards': {'empty': {'plan': str(ready)}, 'gone': {'plan': str(ready) + '.missing'}}}))
            self.assertEqual(board_plans(index, {'not-registered': {}}), ({}, {'registered': 0, 'readable': 0}))
            self.assertEqual(board_plans(index, {'empty': {}, 'gone': {}}), ({'empty': []}, {'registered': 2, 'readable': 1}))
            self.assertEqual(board_plans(index.with_suffix('.missing'), {}), ({}, None))


if __name__ == '__main__':
    unittest.main()
