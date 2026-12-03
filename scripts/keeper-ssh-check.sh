#!/usr/bin/env bash
# Proof that a login to <alias> goes through the keeper's ssh agent and nothing else (turn 10).
#
#   bash scripts/keeper-ssh-check.sh <alias>                    # PASS = exit 0 through the keeper
#   bash scripts/keeper-ssh-check.sh <alias> --expect-refused   # PASS = the server refused the login (exit 255 and
#                                                               # "Permission denied"; an unreachable host is a FAIL)
#
# Why not plain `ssh -o IdentityAgent=… <alias>`: that still reads the alias's Host block, which names the private key
# file, so ssh falls back to the file and succeeds without the keeper (found live 2026-11-28). This script resolves the
# alias with `ssh -G`, then logs in with NO config file (-F /dev/null), only the keeper's agent and only the .pub file:
# the private file is never offered. It runs `true` on the host and prints PASS or FAIL, never a key.
# Jump hosts (turn 12): ONE ProxyJump hop that is itself an alias is supported. The jump is resolved the same way and
# reached through a ProxyCommand that also uses only the keeper's agent and the jump's .pub file, so BOTH hops are signed
# by the keeper (two ledger lines). A ProxyCommand alias, a multi-hop jump or a user@host jump is refused (exit 2).
# Exit: 0 PASS, 1 FAIL, 2 usage or an alias it cannot isolate (proxy command, multi-hop jump, no .pub file).
# Test knobs: KEEPER_SSH_CONFIG (the config `ssh -G` reads), KEEPER_SSH_AGENT, KEEPER_KNOWN_HOSTS.
set -u
usage() { sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
alias_="" expect=ok
for a in "$@"; do
  case "$a" in
    --expect-refused) expect=refused ;;
    -h|--help) usage ;;
    -*) echo "unknown option $a" >&2; usage ;;
    *) [ -z "$alias_" ] && alias_=$a || usage ;;
  esac
done
[ -n "$alias_" ] || usage
AGENT="${KEEPER_SSH_AGENT:-/run/keeper/ssh-agent.sock}"
KNOWN="${KEEPER_KNOWN_HOSTS:-$HOME/.ssh/known_hosts}"
cfg=()
[ -n "${KEEPER_SSH_CONFIG:-}" ] && cfg=(-F "$KEEPER_SSH_CONFIG")

# resolve ALIAS: sets r_user r_host r_port r_jump r_pcmd r_hka r_pub from `ssh -G` (its IdentityFile as the .pub file)
resolve() {
  local G f
  G=$(ssh "${cfg[@]}" -G "$1" 2>/dev/null </dev/null) || { echo "FAIL $1: ssh -G could not resolve it"; exit 2; }
  get() { printf '%s\n' "$G" | awk -v k="$1" '$1 == k { sub(/^[^ ]+ /, ""); print }'; }
  r_user=$(get user | head -1) r_host=$(get hostname | head -1) r_port=$(get port | head -1)
  r_jump=$(get proxyjump | head -1) r_pcmd=$(get proxycommand | head -1) r_hka=$(get hostkeyalias | head -1)
  [ "$r_jump" = none ] && r_jump=""
  [ "$r_pcmd" = none ] && r_pcmd=""
  r_pub=""
  while IFS= read -r f; do
    f="${f/#\~/$HOME}"
    [ "${f%.pub}" = "$f" ] && f="$f.pub"
    if [ -r "$f" ]; then r_pub=$f; break; fi
  done < <(get identityfile)
  [ -n "$r_pub" ] || { echo "FAIL $1: no readable .pub file for its IdentityFile"; exit 2; }
}
# isolated_opts: ssh options for the resolved host that use no config file, only the keeper's agent and the .pub file
isolated_opts() {
  iso=(-F /dev/null -o "IdentityAgent=$AGENT" -o IdentitiesOnly=yes -o BatchMode=yes -o "IdentityFile=$r_pub"
       -o "UserKnownHostsFile=$KNOWN" -o StrictHostKeyChecking=yes -o PreferredAuthentications=publickey
       -o ConnectTimeout=10 -o LogLevel=ERROR -p "$r_port" -l "$r_user")
  [ -n "$r_hka" ] && [ "$r_hka" != none ] && iso+=(-o "HostKeyAlias=$r_hka")
}

resolve "$alias_"
if [ -n "$r_pcmd" ]; then
  echo "FAIL $alias_: it goes through a proxy command; this check cannot isolate the keeper for it"
  exit 2
fi
jumpcmd="" jumpnote=""
if [ -n "$r_jump" ]; then
  j=$r_jump
  case "$j" in
    *,*|*@*|*:*) echo "FAIL $alias_: only one jump hop given as an alias is supported (ProxyJump $j)"; exit 2 ;;
  esac
  t_user=$r_user t_host=$r_host t_port=$r_port t_hka=$r_hka t_pub=$r_pub
  resolve "$j"
  if [ -n "$r_jump" ] || [ -n "$r_pcmd" ]; then
    echo "FAIL $alias_: its jump host $j has its own jump or proxy command"; exit 2
  fi
  isolated_opts
  jumpcmd="ssh$(printf ' %q' "${iso[@]}" -W '%h:%p' "$r_host")"
  jumpnote=" via $j ($r_user@$r_host port $r_port, key ${r_pub/#$HOME/\~})"
  r_user=$t_user r_host=$t_host r_port=$t_port r_hka=$t_hka r_pub=$t_pub r_jump=$j
fi
user=$r_user host=$r_host port=$r_port hka=$r_hka pub=$r_pub

isolated_opts
opts=("${iso[@]}")
[ -n "$jumpcmd" ] && opts+=(-o "ProxyCommand=$jumpcmd")
err=$(ssh "${opts[@]}" "$host" true 2>&1 >/dev/null </dev/null)
rc=$?
last=$(printf '%s\n' "$err" | tr -d '\r' | sed '/^$/d' | tail -1 | cut -c1-200)
echo "  $user@$host port $port, key ${pub/#$HOME/\~}$jumpnote, agent $AGENT: ssh exit $rc${last:+ ($last)}"
if [ "$expect" = ok ] && [ $rc -eq 0 ]; then
  echo "PASS $alias_: logged in through the keeper's agent. Ledger proof (root): sudo grep -P 'ssh\\t[^\\t]+\\t$alias_\\tsign\\tok' /var/lib/keeper/ledger.tsv | tail -1"
  exit 0
fi
if [ "$expect" = refused ] && [ $rc -eq 255 ]; then
  if printf '%s' "$err" | grep -q 'Permission denied'; then
    echo "PASS $alias_: refused, as expected (no signature for this host). Ledger proof (root): sudo grep -P 'ssh\\t-\\t[0-9a-f]{12}\\tbind\\tunknown-host' /var/lib/keeper/ledger.tsv | tail -1"
    exit 0
  fi
  echo "FAIL $alias_: ssh exit 255 but not an authentication refusal (the host was not reached?): proves nothing"
  exit 1
fi
echo "FAIL $alias_: expected $([ "$expect" = ok ] && echo 'exit 0' || echo 'exit 255 (refused)'), got $rc"
exit 1
