"""Tests for safeout.py: only whitelisted things can reach an output."""
import io
import unittest

import safeout

FAKE_KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE"


class WhitelistTest(unittest.TestCase):
    def test_a_field_that_is_not_on_the_whitelist_is_refused(self):
        with self.assertRaises(safeout.Unsafe):
            safeout.render(content="anything")

    def test_integers_must_be_integers(self):
        self.assertEqual(safeout.render(count=3), "3")
        for bad in ("3", -1, 1.5, True, None):
            with self.assertRaises(safeout.Unsafe):
                safeout.render(count=bad)

    def test_seconds_are_non_negative_integers(self):
        self.assertEqual(safeout.render_pairs(seconds=901), "seconds=901")
        for bad in ("901", -1, 1.5, True, None, FAKE_KEY):
            with self.assertRaises(safeout.Unsafe):
                safeout.render(seconds=bad)

    def test_a_location_with_a_secret_shape_stops_the_program(self):
        with self.assertRaises(safeout.Unsafe):
            safeout.render(location="file@12#" + FAKE_KEY)
        with self.assertRaises(safeout.Unsafe):
            safeout.render(location="café")  # not printable ASCII

    def test_a_secret_shaped_path_part_is_replaced(self):
        self.assertEqual(safeout.safe_path("/tmp/" + FAKE_KEY + "/x.txt"), "/tmp/<shaped>/x.txt")
        self.assertEqual(safeout.safe_path("/tmp/ok dir/x.txt"), "/tmp/ok dir/x.txt")
        uuid_name = "/s/74cc7ce6-e941-4eb7-9587-5aa9f85b7891.checkpoint.92ca9092-fbf3-4625-a6eb-91e622c30ebe.jsonl"
        self.assertEqual(safeout.safe_path(uuid_name), uuid_name)  # session files are named by UUID

    def test_identifiers_must_look_like_identifiers_and_be_clean(self):
        self.assertEqual(safeout.ident("notes_body"), "notes_body")
        self.assertEqual(safeout.ident(FAKE_KEY), "<shaped>")
        self.assertEqual(safeout.ident("has space"), "<shaped>")
        self.assertEqual(safeout.ident("a" * 70), "<shaped>")

    def test_a_digest_exists_only_for_values_of_20_or_more_characters(self):
        self.assertIsNone(safeout.value_digest("hunter2FAKE"))
        self.assertIsNone(safeout.value_digest("x" * 19))
        d = safeout.value_digest("x" * 20)
        self.assertRegex(d, r"^[0-9a-f]{12}$")
        self.assertEqual(d, safeout.digest12("x" * 20))

    def test_begin_line_prints_a_pem_header_and_nothing_else(self):
        self.assertEqual(safeout.begin_line("-----BEGIN PRIVATE KEY-----\n"), "-----BEGIN PRIVATE KEY-----")
        self.assertEqual(safeout.begin_line("dbedcefaebbbebbfdcbc"), "non-PEM")
        self.assertEqual(safeout.begin_line("-----BEGIN PRIVATE KEY----- extra"), "non-PEM")

    def test_a_row_has_the_fields_in_the_order_given_and_the_rule_ids_are_checked(self):
        line = safeout.render(time="2026-11-27T17:00:00Z", store="sessions", location="a/b@12", detector="d2-anthropic", **{"class": "L1"}, writer="-", digest=None, view="jsonl")
        self.assertEqual(line, "2026-11-27T17:00:00Z\tsessions\ta/b@12\td2-anthropic\tL1\t-\t-\tjsonl")
        with self.assertRaises(safeout.Unsafe):
            safeout.render(detector="anthropic")
        with self.assertRaises(safeout.Unsafe):
            safeout.render(**{"class": "L9"})

    def test_out_writes_through_the_same_checks(self):
        buf = io.StringIO()
        out = safeout.Out(buf)
        out.counters("by_rule", {"d2-anthropic": 3})
        self.assertIn("d2-anthropic\t3", buf.getvalue())
        with self.assertRaises(safeout.Unsafe):
            out.msg("bad label with spaces")


if __name__ == "__main__":
    unittest.main()
