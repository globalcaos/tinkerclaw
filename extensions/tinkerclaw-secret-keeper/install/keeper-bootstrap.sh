#!/bin/bash
# Secret Keeper unit 1.4, interim option C (master decision 2026-11-28): a `keeper` user on this Pi and the vault's two
# public keys. Run AS ROOT by the master (GO-LIVE-RUNBOOK.md step 1). Idempotent; it never overwrites a key.
#
# FOR: the recipients file every adoption encrypts to (keeper key + recovery key), the keeper's private key that only
#      the keeper user (and root) can read, and the recovery private key for the architect to print and then delete.
# DERIVED: 2026-11-28, turn 05. Paths follow plan 4.2 and keeperconf.py DEFAULTS. A later move of the keeper to a board
#      changes the recipients file and the spool address only.
# CHANGE: the owner of the spool is --owner (default globalcaos): the user the gateway and the scrubber run as.
#
# Usage: keeper-bootstrap.sh [--root DIR] [--owner USER] [--age-dir DIR]
#   --root DIR   dry run into DIR (no user is created, no chown; any user may run it): tests and rehearsal.
#
# Layout (and the choice the turn-05 brief asked me to state):
#   /var/lib/keeper                0711 keeper:keeper  traverse only: nobody else can list it
#   /var/lib/keeper/keeper.key     0600 keeper:keeper  the keeper's age private key
#   /var/lib/keeper/RECOVERY-KEY-PRINT-AND-DELETE.txt  0600 root:root  the recovery private key, for the architect
#   /var/lib/keeper/spool          0700 OWNER:OWNER   the adoption drop folder. Chosen: owned by the writer, because the
#                                  gateway (ingest filter) and the scrubber both run as OWNER and must create and check
#                                  their own files. It holds cipher text and value-free records only; OWNER can read back
#                                  what it wrote, which is harmless (it cannot decrypt). Root reads it for undo. In Phase 3
#                                  the keeper takes it over (chown keeper, a drop protocol) when the keeper confirms.
#   /etc/keeper/recipients.txt     0644 root:root     two age public keys: keeper first, recovery second
# Exit: 0 done or already done; 2 usage; 3 refused (partial state or not root); 4 the self-check failed.
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"  # useradd, runuser live in /usr/sbin

ROOT=""
OWNER=globalcaos
AGE_DIR=/home/user/.local/bin
while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT="${2:?}"; shift 2 ;;
    --owner) OWNER="${2:?}"; shift 2 ;;
    --age-dir) AGE_DIR="${2:?}"; shift 2 ;;
    *) echo "usage: $0 [--root DIR] [--owner USER] [--age-dir DIR]" >&2; exit 2 ;;
  esac
done
AGE="$AGE_DIR/age"
KEYGEN="$AGE_DIR/age-keygen"
[ -x "$AGE" ] && [ -x "$KEYGEN" ] || { echo "age or age-keygen not found in $AGE_DIR" >&2; exit 3; }

LIB="$ROOT/var/lib/keeper"
ETC="$ROOT/etc/keeper"
KEY="$LIB/keeper.key"
RECOVERY="$LIB/RECOVERY-KEY-PRINT-AND-DELETE.txt"
RCPT="$ETC/recipients.txt"
SPOOL="$LIB/spool"
DRY=0
[ -n "$ROOT" ] && DRY=1
if [ "$DRY" = 0 ] && [ "$(id -u)" != 0 ]; then
  echo "run as root (or use --root DIR for a dry run)" >&2
  exit 3
fi
say() { echo "keeper-bootstrap: $*"; }
own() { [ "$DRY" = 1 ] || chown "$1" "$2"; }
as_owner() { if [ "$DRY" = 1 ]; then "$@"; else runuser -u "$OWNER" -- "$@"; fi; }

# 1. the user
if [ "$DRY" = 1 ]; then
  say "dry run: would create system user keeper (no login)"
elif id keeper >/dev/null 2>&1; then
  say "user keeper exists"
else
  useradd --system --no-create-home --home-dir /var/lib/keeper --shell /usr/sbin/nologin keeper
  say "user keeper created"
fi

# 2. folders
install -d -m 0711 "$LIB"; own keeper:keeper "$LIB"
install -d -m 0700 "$SPOOL"; own "$OWNER:$OWNER" "$SPOOL"
install -d -m 0755 "$ETC"; own root:root "$ETC"

# 3. keys: never overwrite. Both present and consistent = already done. Anything else partial = refuse.
if [ -e "$KEY" ] || [ -e "$RCPT" ]; then
  if [ -e "$KEY" ] && [ -e "$RCPT" ]; then
    want="$("$KEYGEN" -y "$KEY")"
    first="$(grep -v '^#' "$RCPT" | grep -v '^$' | head -1)"
    n="$(grep -v '^#' "$RCPT" | grep -c '^age1' || true)"
    if [ "$want" = "$first" ] && [ "$n" = 2 ]; then
      say "already set up: keys left as they are"
      exit 0
    fi
  fi
  say "REFUSED: a key or the recipients file exists but the pair is not complete and consistent; nothing changed"
  exit 3
fi
[ -e "$RECOVERY" ] && { say "REFUSED: a recovery key file exists without a keeper key; nothing changed"; exit 3; }

umask 077
"$KEYGEN" -o "$KEY" 2>/dev/null
chmod 0600 "$KEY"; own keeper:keeper "$KEY"
"$KEYGEN" -o "$RECOVERY" 2>/dev/null
chmod 0600 "$RECOVERY"; own root:root "$RECOVERY"
K_PUB="$("$KEYGEN" -y "$KEY")"
R_PUB="$("$KEYGEN" -y "$RECOVERY")"
[ "$K_PUB" != "$R_PUB" ] || { say "the two keys are equal: stop"; exit 4; }
umask 022
printf '%s\n%s\n' "$K_PUB" "$R_PUB" > "$RCPT.tmp"
chmod 0644 "$RCPT.tmp"; own root:root "$RCPT.tmp"
mv "$RCPT.tmp" "$RCPT"

# 4. self-check with a made-up value (FAKE marker): OWNER encrypts to both; each private key opens it alone.
T="$(mktemp -d)"
chmod 0700 "$T"; own "$OWNER" "$T"
probe="keeper-bootstrap-FAKE-probe-$RANDOM$RANDOM"
printf '%s' "$probe" | as_owner "$AGE" -R "$RCPT" -o "$T/probe.age"
for id in "$KEY" "$RECOVERY"; do
  got="$("$AGE" -d -i "$id" "$T/probe.age")"
  [ "$got" = "$probe" ] || { rm -f "$T/probe.age"; rmdir "$T"; say "SELF-CHECK FAILED: a key does not open the probe"; exit 4; }
done
rm -f "$T/probe.age"; rmdir "$T"
if [ "$DRY" = 0 ]; then
  if runuser -u "$OWNER" -- test -r "$KEY" || runuser -u "$OWNER" -- test -r "$RECOVERY"; then
    say "SELF-CHECK FAILED: $OWNER can read a private key"; exit 4
  fi
  runuser -u "$OWNER" -- test -w "$SPOOL" || { say "SELF-CHECK FAILED: $OWNER cannot write the spool"; exit 4; }
fi
say "done. recipients: $RCPT (2 public keys)"
say "keeper key: $KEY (0600 keeper). spool: $SPOOL (0700 $OWNER)"
say "the architect: print $RECOVERY on paper, check the print, then delete it with: shred -u $RECOVERY"
