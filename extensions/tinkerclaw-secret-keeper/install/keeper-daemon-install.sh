#!/bin/bash
# Secret Keeper daemon v1: install (root). Idempotent; never overwrites the config, the catalogue, the client tokens
# or anything in the vault. --root DIR: dry run into DIR (no group, no chown, no systemctl; any user may run it).
#
# FOR: putting keeperd on this Pi as system user `keeper` (master decision Q1 = C, interim) so Jarvis can USE keys
#      through the http verb without HAVING them. DERIVED: 2026-11-28, turn 07. CHANGE: moving the keeper to its own
#      machine later = run this there and change KEEPER_SOCKET / KEEPER_PROXY in the clients.
# What it does:
#   1. group keeper-clients; adds OWNER and keeper to it
#   2. root-owned code copy /opt/keeper (keeperd.py, ssh_agent.py, sockacl.py, programs.py, keeper-program.py, door.py, webauthn.py, owned.py, keeper-owned.py, registry*.py, keeper-registry.py, keeper-pwcheck.py (root helper, its own socket unit), import_*.py, detect.py, rules/detectors.json, bin/age): the daemon never runs
#      code or a binary that OWNER can write (the source tree and ~/.local/bin are OWNER's)
#   3. /etc/keeper/keeperd.json, catalogue.json (0644 root), client-tokens (0640 root:keeper-clients + read ACL, one fresh
#      random token for "jarvis") -- each only when absent
#   4. /var/lib/keeper/vault (0700 keeper); the unit in /etc/systemd/system; enable --now; the socket must appear
#   turn 15: client-tokens becomes root:keeper-clients 0640 (an existing file is migrated in place, content kept) with a
#   read ACL for each allowed uid and for keeper; /opt/keeper/MANIFEST says which commit is installed; a changed
#   stager is refused unless --update-stager is given.
# Usage: keeper-daemon-install.sh [--root DIR] [--owner USER] [--age-dir DIR] [--port N] [--update-stager]
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT="$(cd "$HERE/.." && pwd)"
ROOT=""
OWNER=globalcaos
AGE_DIR=/home/user/.local/bin
PORT=18921
UPDATE_STAGER=0
while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT="${2:?}"; shift 2 ;;
    --owner) OWNER="${2:?}"; shift 2 ;;
    --age-dir) AGE_DIR="${2:?}"; shift 2 ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --update-stager) UPDATE_STAGER=1; shift ;;
    *) echo "usage: $0 [--root DIR] [--owner USER] [--age-dir DIR] [--port N] [--update-stager]" >&2; exit 2 ;;
  esac
done
DRY=0
[ -n "$ROOT" ] && DRY=1
if [ "$DRY" = 0 ] && [ "$(id -u)" != 0 ]; then echo "run as root (or --root DIR for a dry run)" >&2; exit 3; fi
say() { echo "keeper-daemon-install: $*"; }
own() { [ "$DRY" = 1 ] || chown "$1" "$2"; }
[ -x "$AGE_DIR/age" ] || { say "age not found in $AGE_DIR"; exit 3; }
# turn 14 (attack review, finding 1): the source must not be writable by OWNER. Run as root, this script refuses a
# source whose directory or any parent is not root-owned, or is writable by group or others: the tree in ~/src
# belongs to the agent's user. Stage the reviewed commit first (install/keeper-stage.py, from /opt/keeper/bin).
if [ "$DRY" = 0 ]; then
  d="$EXT"
  while :; do
    if [ "$(stat -c %u "$d")" != 0 ] || [ $(( 0$(stat -c %a "$d") & 022 )) != 0 ]; then
      say "REFUSED: $d is not root-owned or is writable by others; stage the reviewed commit with keeper-stage.py and run the staged copy"
      exit 4
    fi
    [ "$d" = / ] && break
    d="$(dirname "$d")"
  done
fi
OWNER_UID="$(id -u "$OWNER")"

# turn 15: the stager is the root of trust for every later install. A new version of it must be a deliberate, visible
# act: refused unless --update-stager, and both sums are printed so the change can be matched with what was read.
STAGER_NEW="$EXT/install/keeper-stage.py"
STAGER_OLD="$ROOT/opt/keeper/bin/keeper-stage.py"
if [ -e "$STAGER_OLD" ] && ! cmp -s "$STAGER_OLD" "$STAGER_NEW"; then
  say "the stager differs: installed sha256 $(sha256sum < "$STAGER_OLD" | cut -d' ' -f1)"
  say "                    this commit's sha256 $(sha256sum < "$STAGER_NEW" | cut -d' ' -f1)"
  if [ "$UPDATE_STAGER" != 1 ]; then
    say "REFUSED: read the new install/keeper-stage.py, then run again with --update-stager"
    exit 5
  fi
  say "--update-stager given: the new stager replaces the installed one"
fi

# 1. group
if [ "$DRY" = 1 ]; then
  say "dry run: would create group keeper-clients and add $OWNER and keeper to it"
else
  getent group keeper-clients >/dev/null || groupadd --system keeper-clients
  usermod -aG keeper-clients "$OWNER"
  usermod -aG keeper-clients keeper
fi

# 2. root-owned code
OPT="$ROOT/opt/keeper"
install -d -m 0755 "$OPT" "$OPT/rules" "$OPT/bin"
install -m 0755 "$EXT/keeper/keeperd.py" "$OPT/keeperd.py"
install -m 0644 "$EXT/keeper/heartbeat.py" "$OPT/heartbeat.py"  # turn 11: the watch on the scrubber; root runs its ack
own root:root "$OPT/heartbeat.py"
install -m 0755 "$EXT/keeper/import_env.py" "$OPT/import_env.py"  # root runs it: never from OWNER's tree
install -m 0644 "$EXT/keeper/ssh_agent.py" "$OPT/ssh_agent.py"  # the ssh verb (turn 09), imported by keeperd
install -m 0644 "$EXT/keeper/sockacl.py" "$OPT/sockacl.py"  # turn 10: ACL per allowed uid on both sockets
install -m 0644 "$EXT/keeper/programs.py" "$OPT/programs.py"  # turn 16: one identity per program, imported by keeperd
install -m 0755 "$EXT/keeper/keeper-program.py" "$OPT/keeper-program.py"  # turn 16: root's side of the program acts
install -m 0755 "$EXT/keeper/keeper-config.py" "$OPT/keeper-config.py"  # turn 19: the ONE way to change keeperd.json
install -m 0755 "$EXT/keeper/spool_check.py" "$OPT/spool_check.py"  # turn 19: root's check of the scrubber's spool
install -m 0755 "$EXT/keeper/import_ssh.py" "$OPT/import_ssh.py"  # root runs it: never from OWNER's tree
install -m 0755 "$EXT/keeper/door.py" "$OPT/door.py"  # the Door (turn 10); enrol-start runs as the keeper user
install -m 0644 "$EXT/keeper/webauthn.py" "$OPT/webauthn.py"
install -m 0644 "$EXT/keeper/owned.py" "$OPT/owned.py"  # turn 24: values the owner keeps, shown at the Door only
install -m 0644 "$EXT/keeper/keeper_client.py" "$OPT/keeper_client.py"  # the socket client keeper-owned.py and keeper-registry.py import
own root:root "$OPT/keeper_client.py"
install -m 0755 "$EXT/keeper/keeper-owned.py" "$OPT/keeper-owned.py"  # turn 24: root imports a sealed file as an owned entry
install -m 0644 "$EXT/keeper/registry.py" "$OPT/registry.py"  # turn 25: the cards of the secret registry
install -m 0644 "$EXT/keeper/registry_door.py" "$OPT/registry_door.py"  # turn 25: its page and routes at the Door
install -m 0755 "$EXT/keeper/keeper-registry.py" "$OPT/keeper-registry.py"  # turn 25: root imports cards
install -m 0755 "$EXT/install/keeper-pwcheck.py" "$OPT/keeper-pwcheck.py"  # turn 25: root answers yes or no to the password
for f in "$OPT/registry.py" "$OPT/registry_door.py" "$OPT/keeper-registry.py" "$OPT/keeper-pwcheck.py"; do own root:root "$f"; done
install -m 0644 "$EXT/scrubber/detect.py" "$OPT/detect.py"
install -m 0644 "$EXT/rules/detectors.json" "$OPT/rules/detectors.json"
install -m 0755 "$AGE_DIR/age" "$OPT/bin/age.new"
# age must be a binary we pinned (the keeper runs it with its key on every decrypt). Checked on the COPY, so a swap of
# the source between the check and the copy cannot win.
AGE_SUM="$(sha256sum "$OPT/bin/age.new" | cut -d' ' -f1)"
if ! grep -q "^$AGE_SUM " "$EXT/install/age.sha256"; then
  rm -f "$OPT/bin/age.new"
  say "REFUSED: $AGE_DIR/age (sha256 ${AGE_SUM:0:12}) is not pinned in install/age.sha256"; exit 4
fi
mv -f "$OPT/bin/age.new" "$OPT/bin/age"
install -m 0755 "$EXT/install/keeper-stage.py" "$OPT/bin/keeper-stage.py"  # turn 14: the next install stages from here
own root:root "$OPT/bin/keeper-stage.py"
install -m 0755 "$EXT/install/keeper-upgrade.py" "$OPT/bin/keeper-upgrade.py"  # 2026-11-29: stage, check, install, back by itself
own root:root "$OPT/bin/keeper-upgrade.py"
# turn 15: what is installed, in one read (keeper-status.sh shows its commit line). A stage has a MANIFEST; any other
# source (a dry run from the tree) says so instead of leaving the last commit's MANIFEST in place.
if [ -f "$EXT/MANIFEST" ]; then
  install -m 0644 "$EXT/MANIFEST" "$OPT/MANIFEST"
else
  printf 'commit unknown (installed from %s, not a stage)\n' "$EXT" > "$OPT/MANIFEST"; chmod 0644 "$OPT/MANIFEST"
fi
own root:root "$OPT/MANIFEST"
for f in "$OPT" "$OPT/keeperd.py" "$OPT/import_env.py" "$OPT/ssh_agent.py" "$OPT/sockacl.py" "$OPT/programs.py" "$OPT/keeper-program.py" "$OPT/keeper-config.py" "$OPT/spool_check.py" "$OPT/import_ssh.py" "$OPT/door.py" "$OPT/webauthn.py" "$OPT/detect.py" "$OPT/rules" "$OPT/rules/detectors.json" "$OPT/bin" "$OPT/bin/age"; do own root:root "$f"; done

# 3. config, catalogue, client token (only when absent)
ETC="$ROOT/etc/keeper"
install -d -m 0755 "$ETC"
if [ ! -e "$ETC/keeperd.json" ]; then
  printf '{\n  "_note": "Secret Keeper daemon config (turn 07). Root-owned; the daemon reads it.",\n  "allowed_uids": [%s],\n  "proxy_port": %s\n}\n' "$OWNER_UID" "$PORT" > "$ETC/keeperd.json"
  chmod 0644 "$ETC/keeperd.json"; own root:root "$ETC/keeperd.json"
  say "wrote $ETC/keeperd.json (allowed uid $OWNER_UID, proxy 127.0.0.1:$PORT)"
else
  say "kept the existing $ETC/keeperd.json"
fi
if [ ! -e "$ETC/catalogue.json" ]; then
  install -m 0644 "$EXT/keeper/catalogue.json" "$ETC/catalogue.json"; own root:root "$ETC/catalogue.json"
  say "wrote $ETC/catalogue.json"
elif ! cmp -s "$EXT/keeper/catalogue.json" "$ETC/catalogue.json"; then
  say "kept the existing $ETC/catalogue.json (differs from the shipped one: review with diff, a change is a root act)"
fi
TOK="$ETC/client-tokens"
[ -L "$TOK" ] && { say "REFUSED: $TOK is a symlink"; exit 4; }
if [ ! -e "$TOK" ]; then
  umask 027
  printf '# name token (Secret Keeper http verb clients)\njarvis %s\n' "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" > "$TOK"
  umask 022
  say "wrote $TOK (one token for jarvis; never printed)"
fi
# turn 15 (attack review): root-owned, so the agent's user can no longer rewrite it (add a client, swap a token) or
# change its mode. An existing file is migrated IN PLACE: chown and chmod keep the inode and the content. Readers keep
# access through an ACL entry, as on the sockets: the running services got their groups before keeper-clients existed.
# It holds Jarvis's own proxy token, not a provider key.
was="$(stat -c '%U:%G %a' "$TOK")"
chmod 0640 "$TOK"
[ "$DRY" = 1 ] || chown root:keeper-clients "$TOK"
READERS="$(python3 -I -c 'import json,sys; print(" ".join(str(int(u)) for u in json.load(open(sys.argv[1])).get("allowed_uids", [])))' "$ETC/keeperd.json")"
getent passwd keeper >/dev/null && READERS="$READERS $(id -u keeper)"
acl=""
for u in $READERS; do acl="${acl:+$acl,}u:$u:r"; done
if [ -n "$acl" ] && setfacl -m "$acl" "$TOK"; then
  say "$TOK: was $was, now $(stat -c '%U:%G %a' "$TOK") with read ACL for uids $READERS"
else
  say "WARNING: $TOK: no read ACL set (setfacl failed or no allowed uid); readers need the keeper-clients group"
fi

# 4. vault and unit
LIB="$ROOT/var/lib/keeper"
install -d -m 0700 "$LIB/vault"; own keeper:keeper "$LIB/vault"
# turn 16: program token files. 0711: a program's uid can open its own file (read ACL on the file) but cannot list
# the folder; /var/lib/keeper itself stays 0700.
install -d -m 0711 "$ROOT/var/lib/keeper-programs"; own keeper:keeper "$ROOT/var/lib/keeper-programs"
UNIT="$ROOT/etc/systemd/system/keeper.service"
install -d -m 0755 "$(dirname "$UNIT")"
install -m 0644 "$EXT/keeper/keeper.service" "$UNIT"
# turn 25: the password helper. Socket-activated, root; the account it checks is OWNER's, fixed here and not by callers.
PWDIR="$(dirname "$UNIT")"
install -m 0644 "$EXT/install/keeper-pwcheck.socket" "$PWDIR/keeper-pwcheck.socket"
sed "s/@OWNER@/$OWNER/g" "$EXT/install/keeper-pwcheck.service" > "$PWDIR/keeper-pwcheck.service"
chmod 0644 "$PWDIR/keeper-pwcheck.service"; own root:root "$PWDIR/keeper-pwcheck.service"
if [ "$DRY" = 1 ]; then
  say "dry run done under $ROOT"
  exit 0
fi
systemctl daemon-reload
systemctl enable --now keeper-pwcheck.socket
systemctl try-restart keeper-pwcheck.service  # a running helper picks up the new code
systemctl enable --now keeper.service
systemctl restart keeper.service
for i in $(seq 1 30); do [ -S /run/keeper/keeper.sock ] && break; sleep 0.5; done
[ -S /run/keeper/keeper.sock ] || { say "the socket did not appear: journalctl -u keeper"; exit 4; }
say "running: socket /run/keeper/keeper.sock, proxy 127.0.0.1:$PORT."
say "$OWNER's running services reach both sockets at once through the ACL (sockacl.py, one entry per allowed uid); the keeper-clients group adds the same access from $OWNER's next login. Check: bash scripts/keeper-status.sh shows the vault count."
