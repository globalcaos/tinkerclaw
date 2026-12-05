#!/bin/bash
# Secret Keeper: undo ONE redaction (plan 4.7 "you can undo any redaction"). Root only by design: it needs the keeper's
# private key. Run by the master or the architect, never by a model turn.
#
# FOR: putting back a line, a cell or an archive the scrubber changed, e.g. a false alarm.
# DERIVED: 2026-11-28, turn 05. Root decrypts the undo object; the store is written by its OWNER (runuser), so root
#      never creates a root-owned -wal/-shm file next to a database the gateway writes.
# CHANGE: paths follow keeper-bootstrap.sh. --redact points at the scrubber's redact.py.
#
# Usage: keeper-undo.sh HANDLE [--root DIR] [--owner USER] [--redact PATH] [--age-dir DIR]
#        keeper-undo.sh --restore-db DB [--state FILE] [--root DIR] [--owner USER] [--age-dir DIR]
#   --restore-db  writes the database's full backup (decrypted with the keeper key when sealed) to a NEW file
#                 DB.keeper-restore-<UTC stamp> beside it, owned by OWNER, and checks it with quick_check. It never
#                 replaces the live database: that needs its writer stopped and is the operator's decision; the script
#                 prints the two commands. --state: the scrubber state, a .db (turn 28) or the older .json
#                 (default ~OWNER/.local/state/keeper/scrubber-state.db, or scrubber-state.json when there is no database).
#   HANDLE  [[SECRET:xxxxxxxx]] or the 8 characters
#   --root  dry run against DIR/var/lib/keeper (tests: no root needed, no runuser)
# Note: the value comes back in plain text. The scrubber will find it again and redact it after its 300 s wait unless
# the path is in `never` of ~/.config/keeper/scrubber.json, or the kill switch is on. That is the safe default.
# Exit: 0 restored; 2 usage; 3 not root; 4 no record; 5 the store changed since (nothing written); 6 decrypt failed.
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"  # useradd, runuser live in /usr/sbin

H="${1:-}"
[ -n "$H" ] || { echo "usage: $0 HANDLE [--root DIR] [--owner USER] [--redact PATH] | --restore-db DB [--state FILE]" >&2; exit 2; }
shift
RESTORE_DB=""
STATE=""
if [ "$H" = "--restore-db" ]; then RESTORE_DB="${1:?--restore-db needs a database path}"; shift; fi
ROOT=""
OWNER=globalcaos
REDACT=/home/user/src/tinkerclaw/extensions/tinkerclaw-secret-keeper/scrubber/redact.py
AGE_DIR=/home/user/.local/bin
while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT="${2:?}"; shift 2 ;;
    --owner) OWNER="${2:?}"; shift 2 ;;
    --redact) REDACT="${2:?}"; shift 2 ;;
    --age-dir) AGE_DIR="${2:?}"; shift 2 ;;
    --state) STATE="${2:?}"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
if [ -n "$RESTORE_DB" ]; then H="aaaaaaaa"; fi  # no handle in this mode
if ! [[ "$H" =~ ^(\[\[SECRET:)?([a-z2-7]{8})(\]\])?$ ]]; then
  echo "not a handle" >&2; exit 2
fi
HID="${BASH_REMATCH[2]}"
SPOOL="$ROOT/var/lib/keeper/spool"
KEY="$ROOT/var/lib/keeper/keeper.key"
DRY=0
[ -n "$ROOT" ] && DRY=1
if [ "$DRY" = 0 ] && [ "$(id -u)" != 0 ]; then echo "run as root" >&2; exit 3; fi
as_owner() { if [ "$DRY" = 1 ]; then "$@"; else runuser -u "$OWNER" -- "$@"; fi; }

if [ -n "$RESTORE_DB" ]; then
  if [ -z "$STATE" ]; then
    sd="$(getent passwd "$OWNER" | cut -d: -f6)/.local/state/keeper"
    STATE="$sd/scrubber-state.db"
    [ -e "$STATE" ] || STATE="$sd/scrubber-state.json"
  fi
  # the record, read as OWNER (path names only)
  bk="$(as_owner python3 -I -c '
import json, sqlite3, sys
state, db = sys.argv[1], sys.argv[2]
if state.endswith(".db"):
    con = sqlite3.connect("file:%s?mode=ro" % state, uri=True, timeout=60)
    row = con.execute("SELECT v FROM t_backups WHERE k = ?", (db,)).fetchone()
    r = json.loads(row[0]) if row else None
else:
    r = json.load(open(state))["backups"].get(db)
print(r["file"] if r else "")
' "$STATE" "$RESTORE_DB")" || { echo "cannot read the scrubber state" >&2; exit 4; }
  [ -n "$bk" ] && [ -e "$bk" ] || { echo "no backup record for this database" >&2; exit 4; }
  out="$RESTORE_DB.keeper-restore-$(date -u +%Y%m%dT%H%M%SZ)"
  [ -e "$out" ] && { echo "restore file exists already" >&2; exit 2; }
  case "$bk" in
    *.age)
      set +e
      "$AGE_DIR/age" -d -i "$KEY" "$bk" | as_owner sh -c 'umask 077; cat > "$1"' sh "$out"
      rc=("${PIPESTATUS[@]}")
      set -e
      [ "${rc[0]}" = 0 ] && [ "${rc[1]}" = 0 ] || { as_owner rm -f "$out"; echo "the keeper key does not open the backup" >&2; exit 6; } ;;
    *) as_owner sh -c 'umask 077; cp "$1" "$2"' sh "$bk" "$out" ;;
  esac
  chk="$(as_owner python3 -I -c 'import sqlite3,sys; print(sqlite3.connect("file:%s?mode=ro" % sys.argv[1], uri=True).execute("PRAGMA quick_check").fetchone()[0])' "$out")"
  [ "$chk" = ok ] || { echo "the restored copy fails quick_check: kept at $out for inspection" >&2; exit 5; }
  echo "restored copy: $out (quick_check ok)"
  echo "to put it live, with the program that writes this database STOPPED (the operator's decision; rows written since the backup are lost):"
  echo "  mv '$RESTORE_DB' '$RESTORE_DB.before-restore' && mv '$out' '$RESTORE_DB'   (and any -wal/-shm of the old file aside too)"
  exit 0
fi

obj="$(as_owner python3 -I "$REDACT" --undo-object "$HID" --spool "$SPOOL")" || { echo "no undo record for this handle" >&2; exit 4; }
[[ "$obj" =~ ^(line|cell|archive)-[a-z2-7]{8}\.age$ ]] || { echo "unexpected undo object name" >&2; exit 4; }
# The plain text exists only in this pipe: age's stdout -> redact.py's stdin. Never a file, never this shell's output.
set +e
"$AGE_DIR/age" -d -i "$KEY" "$SPOOL/$obj" | as_owner python3 -I "$REDACT" --undo "$HID" --spool "$SPOOL" --undo-original-stdin > /tmp/keeper-undo.$$ 2>&1
rc=("${PIPESTATUS[@]}")
set -e
out="$(cat /tmp/keeper-undo.$$)"; rm -f /tmp/keeper-undo.$$
[ "${rc[0]}" = 0 ] || { echo "the keeper key does not open the undo object" >&2; exit 6; }
echo "$out"
case "$out" in
  *status=restored*) echo "restored. The scrubber redacts it again after 300 s unless the path is in 'never' or STOP is set."; exit 0 ;;
  *file_changed_since_redaction*) exit 5 ;;
  *) exit 4 ;;
esac
