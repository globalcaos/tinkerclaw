#!/bin/bash
# Append one line to a build charter's review log, stamped from the clock.
#
#   review-log.sh <charter.md> <text ...>
#
# Writes "- YYYY-MM-DD HH:MM <text>" at the end of the file (the review log is the charter's last
# section) and prints the line.
# Why: a review-log time typed into the command was wrong four times (2026-10-02, 2026-10-03,
# 2026-11-28, and 2026-11-29: a line stamped 01:15 by a command that ran at 01:06). The time is
# not an argument here, and a text that starts with a date or a time of its own is refused.
set -eu
F=${1:?charter file}; shift
T="$*"
[ -f "$F" ] || { echo "no such charter: $F" >&2; exit 2; }
[ -n "$T" ] || { echo "no text" >&2; exit 2; }
if printf '%s' "$T" | /usr/bin/grep -qE '^[-* ]*([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}:[0-9]{2})'; then
  echo "the text starts with a date or a time: leave it out, this script stamps the line" >&2
  exit 3
fi
[ -z "$(tail -c1 "$F")" ] || printf '\n' >> "$F"   # a file without a final newline would join two lines
L="- $(date '+%Y-%m-%d %H:%M') $T"
printf '%s\n' "$L" >> "$F"
printf '%s\n' "$L"
