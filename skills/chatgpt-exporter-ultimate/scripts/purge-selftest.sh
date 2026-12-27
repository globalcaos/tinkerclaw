#!/bin/bash
# Regression tests for the --purge path of export.sh.
#
# --purge is the only destructive thing in this package, so its refusals are tested rather than
# asserted. Everything here happens inside a throwaway HOME under $TMPDIR: the test never touches
# your real home directory, your real exports, or the network.
#
# Since 1.9.4 purge deletes only the files the manifest's `files` key lists, so every fixture
# manifest below lists the files it expects deleted. Cases 16-26 cover that list, including the
# refusal of a pre-1.9.4 manifest that has none. Since 1.9.6 a target reached through a symbolic link
# inside home is refused before the prompt (cases 27-30), while a home that is itself a link keeps
# working (31-33). The round trip at the end drives the real relay
# (export-conversations.ts, with a stub for the browser) and then purges what it wrote; it needs
# node and is skipped, not passed, without it.
#
# Run:  ./scripts/purge-selftest.sh

set -u

HERE=$(cd -- "$(dirname -- "$0")" && pwd)
EXPORT_SH="$HERE/export.sh"
MANIFEST_NAME=".chatgpt-export-manifest.json"

if ! command -v script >/dev/null 2>&1; then
  echo "SKIP: this test needs util-linux \`script\` to give export.sh a pty (--purge refuses to run"
  echo "      non-interactively, which is itself the behaviour under test)."
  exit 0
fi

FAKE_HOME=$(mktemp -d) || exit 1
cleanup() { chmod -R u+w "$FAKE_HOME" 2>/dev/null; rm -rf -- "$FAKE_HOME"; }
trap cleanup EXIT

# The relay's Git probe walks up to / (1.9.4), so a stray .git above the temp directory (an empty
# /tmp/.git has been seen) would refuse every round-trip export below for a reason not theirs.
# Same check as dest-safety-selftest.sh and relay-selftest.ts.
_up=$(dirname -- "$(cd "$FAKE_HOME" && pwd -P)")
while :; do
  if [ -e "${_up%/}/.git" ]; then
    echo "✗ cannot run: ${_up%/}/.git sits above the temp directory, so every destination under it" >&2
    echo "  is inside a git repository. Set TMPDIR to a directory outside any git repository." >&2
    exit 2
  fi
  [ "$_up" = "/" ] && break
  _up=$(dirname -- "$_up")
done

PASS=0
FAIL=0

mkmanifest() {
  # $1 = dir, $2 = seconds from now until expiry (may be negative), rest = the names its `files`
  # list records as written, in the exact shape the relay writes (JSON.stringify(m, null, 2)).
  _dir="$1"; _ttl="$2"; shift 2
  mkdir -p "$_dir"
  now=$(date +%s)
  {
    printf '{\n'
    printf '  "format": "chatgpt-export-manifest/1",\n'
    printf '  "tool": "chatgpt-exporter-ultimate",\n'
    printf '  "created_at_epoch": %s,\n' "$now"
    printf '  "expires_at_epoch": %s,\n' "$((now + _ttl))"
    printf '  "expire_days": 30,\n'
    printf '  "index_only": true,\n'
    printf '  "redacted": false,\n'
    if [ $# -eq 0 ]; then
      printf '  "files": []\n'
    else
      printf '  "files": [\n'
      while [ $# -gt 1 ]; do printf '    "%s",\n' "$1"; shift; done
      printf '    "%s"\n' "$1"
      printf '  ]\n'
    fi
    printf '}'
  } > "$_dir/$MANIFEST_NAME"
}

mkoldmanifest() {
  # $1 = dir, $2 = seconds from now until expiry. A manifest as 1.9.3 and earlier wrote it: no
  # `files` list.
  mkdir -p "$1"
  now=$(date +%s)
  cat > "$1/$MANIFEST_NAME" <<M
{
  "format": "chatgpt-export-manifest/1",
  "tool": "chatgpt-exporter-ultimate",
  "created_at_epoch": $now,
  "expires_at_epoch": $((now + $2)),
  "expire_days": 30,
  "index_only": true,
  "redacted": false
}
M
}

run_purge() {
  # $1 = answer typed at the prompt, rest = args. Returns combined output; exit code in RC.
  # HOME is the throwaway home, or $PURGE_HOME when a case sets it for one call.
  answer="$1"; shift
  out=$(printf '%s\n' "$answer" | HOME="${PURGE_HOME:-$FAKE_HOME}" script -q -e -c "bash '$EXPORT_SH' $*" /dev/null 2>&1)
  RC=$?
  printf '%s' "$out"
}

check() {
  # $1 = label, $2 = "gone"|"exists", $3 = path
  if [ "$2" = "gone" ] && [ ! -e "$3" ]; then
    echo "  ✅ $1"; PASS=$((PASS + 1))
  elif [ "$2" = "exists" ] && [ -e "$3" ]; then
    echo "  ✅ $1"; PASS=$((PASS + 1))
  else
    echo "  ❌ $1  (expected $3 to be $2)"; FAIL=$((FAIL + 1))
  fi
}

verdict() {
  # $1 = label, $2 = "" when every expectation held, otherwise what went wrong
  if [ -z "$2" ]; then
    echo "  ✅ $1"; PASS=$((PASS + 1))
  else
    echo "  ❌ $1  ($2)"; FAIL=$((FAIL + 1))
  fi
}

expect_refused() {
  # $1 = label, $2 = export dir, $3 = text the refusal must contain, $4 = optional file outside the
  # export that must survive too, $5 = optional path given to -o (default: the export dir). --purge
  # must delete nothing in the export and refuse before the PURGE prompt.
  _before=$(cd -- "$2" && find . | LC_ALL=C sort)
  run_purge PURGE --purge -o "${5:-$2}" > "$FAKE_HOME/refused.log"
  _after=$(cd -- "$2" 2>/dev/null && find . | LC_ALL=C sort)
  why=""
  [ "$_before" = "$_after" ] || why="something in the export was deleted"
  [ -z "${4:-}" ] || [ -e "$4" ] || why="${why:+$why; }$4 was deleted"
  grep -qF -- "$3" "$FAKE_HOME/refused.log" || why="${why:+$why; }the refusal did not say: $3"
  if grep -q "Type PURGE" "$FAKE_HOME/refused.log"; then why="${why:+$why; }it asked for PURGE first"; fi
  verdict "$1" "$why"
}

listed() {
  # $1 = export dir, $2 = name: does its manifest's `files` list hold that name?
  grep -qxF -e "    \"$2\"" -e "    \"$2\"," -- "$1/$MANIFEST_NAME" 2>/dev/null
}

echo "Testing --purge inside a throwaway HOME: $FAKE_HOME"
echo ""

# 1. A directory this tool did not create must survive, marker absent.
UNMARKED="$FAKE_HOME/.local/share/chatgpt-export/unmarked"
mkdir -p "$UNMARKED"; echo "important" > "$UNMARKED/notes.txt"
run_purge PURGE --purge -o "$UNMARKED" >/dev/null
check "refuses a directory with no manifest" exists "$UNMARKED"

# 2. An index.json alone is NOT proof of ownership (the old bug accepted it).
INDEXONLY="$FAKE_HOME/.local/share/chatgpt-export/indexjson"
mkdir -p "$INDEXONLY"; echo "[]" > "$INDEXONLY/index.json"
run_purge PURGE --purge -o "$INDEXONLY" >/dev/null
check "refuses a directory carrying only index.json" exists "$INDEXONLY"

# 3. $HOME itself must never be a target.
mkmanifest "$FAKE_HOME" 86400
run_purge PURGE --purge -o "$FAKE_HOME" >/dev/null
check "refuses \$HOME itself" exists "$FAKE_HOME"
rm -f "$FAKE_HOME/$MANIFEST_NAME"

# 4. One level below $HOME is too shallow.
SHALLOW="$FAKE_HOME/documents"
mkmanifest "$SHALLOW" 86400
run_purge PURGE --purge -o "$SHALLOW" >/dev/null
check "refuses a directory one level below \$HOME" exists "$SHALLOW"

# 5. Outside $HOME entirely.
OUTSIDE=$(mktemp -d)
mkmanifest "$OUTSIDE" 86400
run_purge PURGE --purge -o "$OUTSIDE" >/dev/null
check "refuses a directory outside \$HOME" exists "$OUTSIDE"

# 6. A symlink under $HOME pointing outside it. The canonical path escapes home, so it is refused
#    even though the literal path starts with $HOME. This is the case a [ -L ] check would miss
#    if the symlink were an intermediate component.
mkdir -p "$FAKE_HOME/.local/share/chatgpt-export"
ln -s "$OUTSIDE" "$FAKE_HOME/.local/share/chatgpt-export/escape"
run_purge PURGE --purge -o "$FAKE_HOME/.local/share/chatgpt-export/escape" >/dev/null
check "refuses a symlink escaping \$HOME" exists "$OUTSIDE"
rm -rf -- "$OUTSIDE"

# 7. Typing anything other than PURGE aborts.
VALID="$FAKE_HOME/.local/share/chatgpt-export/2026-01-31"
mkmanifest "$VALID" 86400
run_purge yes --purge -o "$VALID" >/dev/null
check "aborts when the confirmation word is wrong" exists "$VALID"

# 8. The happy path: a real, marked export directory IS deleted.
run_purge PURGE --purge -o "$VALID" >/dev/null
check "deletes a valid marked export directory" gone "$VALID"

# 9. The sibling must be untouched — purge takes the exact directory, never the parent.
SIB_A="$FAKE_HOME/.local/share/chatgpt-export/2026-02-01"
SIB_B="$FAKE_HOME/.local/share/chatgpt-export/2026-02-02"
mkmanifest "$SIB_A" 86400
mkmanifest "$SIB_B" 86400
run_purge PURGE --purge -o "$SIB_A" >/dev/null
check "deletes only the named export" gone "$SIB_A"
check "leaves its sibling alone" exists "$SIB_B"
check "leaves the parent directory alone" exists "$FAKE_HOME/.local/share/chatgpt-export"

# 10. --purge-expired takes the expired one and leaves the live one.
EXPIRED="$FAKE_HOME/.local/share/chatgpt-export/2025-01-01"
mkmanifest "$EXPIRED" -86400
run_purge PURGE --purge-expired >/dev/null
check "--purge-expired deletes an expired export" gone "$EXPIRED"
check "--purge-expired leaves an unexpired export" exists "$SIB_B"

# 11. Non-interactive purge is refused outright (no pty here, so stdin is a pipe).
STILL="$FAKE_HOME/.local/share/chatgpt-export/2026-03-01"
mkmanifest "$STILL" 86400
printf 'PURGE\n' | HOME="$FAKE_HOME" bash "$EXPORT_SH" --purge -o "$STILL" >/dev/null 2>&1
check "refuses to purge non-interactively" exists "$STILL"

# 12. The relay also accepts a directory that already exists. What else is in there belongs to the user: it
#     survives the purge, while the files the manifest lists go.
MIXED="$FAKE_HOME/Documents/notes"
mkmanifest "$MIXED" 86400 index.json conversations/c1.json
echo "important" > "$MIXED/notes.txt"
echo "[]" > "$MIXED/index.json"
mkdir "$MIXED/conversations"; echo "{}" > "$MIXED/conversations/c1.json"
run_purge PURGE --purge -o "$MIXED" >/dev/null
check "keeps a file this tool did not write" exists "$MIXED/notes.txt"
check "deletes the conversations beside it" gone "$MIXED/conversations"
check "deletes the manifest beside it" gone "$MIXED/$MANIFEST_NAME"

# 13. The directory is swapped for a link to ANOTHER export while the prompt waits. That export passes every check
#     too, so only the path can tell that it is not the one the prompt showed.
SHOWN="$FAKE_HOME/.local/share/chatgpt-export/2026-04-01"
OTHER="$FAKE_HOME/.local/share/chatgpt-export/2026-04-02"
mkmanifest "$SHOWN" 86400
mkmanifest "$OTHER" 86400
LOG="$FAKE_HOME/prompt.log"
: > "$LOG"
{
  for _ in $(seq 100); do grep -q "Type PURGE" "$LOG" && break; sleep 0.1; done
  mv "$SHOWN" "$SHOWN.moved"; ln -s "$OTHER" "$SHOWN"
  echo PURGE
} | HOME="$FAKE_HOME" script -q -f -e -c "bash '$EXPORT_SH' --purge -o '$SHOWN'" "$LOG" >/dev/null 2>&1
check "refuses a directory swapped for a link to another export" exists "$OTHER"

# 14. A --purge-expired whose delete fails must name the folder and exit non-zero. The delete loop used to run in a
#     pipe, i.e. a subshell, so the failure it noted was lost: it printed "Done." and exited 0 with the export still
#     on disk. A conversations/ with no write permission makes rm of the listed conversations/c1.json fail. Root
#     ignores that permission, so as root the failure cannot be staged and the case is skipped.
STUCK="$FAKE_HOME/.local/share/chatgpt-export/2025-02-01"
mkmanifest "$STUCK" -86400 conversations/c1.json
mkdir -p "$STUCK/conversations"
echo "{}" > "$STUCK/conversations/c1.json"
if [ "$(id -u)" -eq 0 ]; then
  echo "  ⏭  --purge-expired exits non-zero and names the folder it could not delete: skipped (running as root)"
else
  STUCK_SHOWN=$(cd -- "$STUCK" && pwd -P)
  chmod a-w "$STUCK/conversations"
  run_purge PURGE --purge-expired > "$FAKE_HOME/stuck.log"
  STUCK_RC=$RC
  chmod u+w "$STUCK/conversations"
  why=""
  [ "$STUCK_RC" -ne 0 ] || why="exit status 0"
  tr -d '\r' < "$FAKE_HOME/stuck.log" | sed 's/^[[:space:]]*//' | grep -qxF -- "$STUCK_SHOWN" \
    || why="${why:+$why; }no output line names $STUCK_SHOWN"
  if grep -q "Done\." "$FAKE_HOME/stuck.log"; then why="${why:+$why; }it printed Done."; fi
  [ -e "$STUCK/$MANIFEST_NAME" ] || why="${why:+$why; }the manifest is gone, so it cannot be run again"
  verdict "--purge-expired exits non-zero and names the folder it could not delete" "$why"
fi
rm -rf -- "$STUCK"

# 15. --purge without -o must take the folder the relay writes by default, which it names with the UTC date
#     (export-conversations.ts: new Date().toISOString()). export.sh used the local date, so wherever the two
#     differ it aimed at another day's folder. At any moment either UTC+14 or UTC-12 has a date other than UTC's;
#     the POSIX spellings stand in where tzdata is missing.
UTC_DAY=$(date -u +%Y-%m-%d)
SKEW_TZ=""
for z in Etc/GMT-14 Etc/GMT+12 '<+14>-14' '<-12>+12'; do
  if [ "$(TZ=$z date +%Y-%m-%d)" != "$UTC_DAY" ]; then SKEW_TZ=$z; break; fi
done
if [ -z "$SKEW_TZ" ]; then
  verdict "--purge without -o takes the UTC-dated folder the relay writes" "found no time zone whose date differs from UTC's"
else
  LOCAL_DAY=$(TZ=$SKEW_TZ date +%Y-%m-%d)
  UTC_DIR="$FAKE_HOME/.local/share/chatgpt-export/$UTC_DAY"
  LOCAL_DIR="$FAKE_HOME/.local/share/chatgpt-export/$LOCAL_DAY"
  rm -rf -- "$UTC_DIR" "$LOCAL_DIR"
  mkmanifest "$UTC_DIR" 86400
  mkmanifest "$LOCAL_DIR" 86400
  TZ=$SKEW_TZ run_purge PURGE --purge >/dev/null
  why=""
  [ ! -e "$UTC_DIR" ] || why="the UTC-dated folder $UTC_DAY is still there"
  [ -e "$LOCAL_DIR" ] || why="${why:+$why; }the local-dated folder $LOCAL_DAY was deleted"
  verdict "--purge without -o takes the UTC-dated folder the relay writes, not the local-dated one (TZ=$SKEW_TZ)" "$why"
  rm -rf -- "$UTC_DIR" "$LOCAL_DIR"
fi

# ---------------------------------------------------------------- 1.9.4: only the files the manifest lists
# 1.9.3 removed conversations/, index.json and summary.md wholesale, whoever wrote them.

# 16. A file of yours inside conversations/ that the manifest does not list survives, and conversations/ with it,
#     while the listed conversation file goes.
OWNCONV="$FAKE_HOME/Documents/own-conversations"
mkmanifest "$OWNCONV" 86400 conversations/c1.json
mkdir -p "$OWNCONV/conversations"
echo "{}" > "$OWNCONV/conversations/c1.json"
echo "mine" > "$OWNCONV/conversations/my-notes.txt"
run_purge PURGE --purge -o "$OWNCONV" >/dev/null
check "keeps an unlisted file of yours in conversations/, and conversations/ with it" exists "$OWNCONV/conversations/my-notes.txt"
check "deletes the listed conversation file beside it" gone "$OWNCONV/conversations/c1.json"

# 17. An index.json and a summary.md of yours survive when the manifest does not list them (this one lists only
#     conversation files), while the listed files go.
OWNTOP="$FAKE_HOME/Documents/own-index"
mkmanifest "$OWNTOP" 86400 conversations/c1.json conversations/c1_first-thread.md
mkdir -p "$OWNTOP/conversations"
echo "{}" > "$OWNTOP/conversations/c1.json"
echo "# First thread" > "$OWNTOP/conversations/c1_first-thread.md"
echo "my index" > "$OWNTOP/index.json"
echo "my summary" > "$OWNTOP/summary.md"
run_purge PURGE --purge -o "$OWNTOP" >/dev/null
check "keeps an index.json of yours that the manifest does not list" exists "$OWNTOP/index.json"
check "keeps a summary.md of yours that the manifest does not list" exists "$OWNTOP/summary.md"
check "deletes the listed conversation files, then the empty conversations/" gone "$OWNTOP/conversations"

# 18. A manifest written before 1.9.4 has no `files` list. --purge refuses it before the prompt, with the reason,
#     and deletes nothing.
OLD="$FAKE_HOME/old/2026-05-01"
mkoldmanifest "$OLD" 86400
echo "[]" > "$OLD/index.json"
echo "# s" > "$OLD/summary.md"
mkdir "$OLD/conversations"; echo "{}" > "$OLD/conversations/c1.json"
expect_refused "refuses a pre-1.9.4 export (no list of written files) before the prompt and deletes nothing" \
  "$OLD" "older version of this tool"

# 19. --purge-expired never deletes a pre-1.9.4 export. It names it with the reason and exits non-zero, and still
#     deletes the valid expired export beside it.
OLDEXP="$FAKE_HOME/.local/share/chatgpt-export/2025-03-01"
NEWEXP="$FAKE_HOME/.local/share/chatgpt-export/2025-03-02"
mkoldmanifest "$OLDEXP" -86400
echo "[]" > "$OLDEXP/index.json"
mkmanifest "$NEWEXP" -86400 index.json
echo "[]" > "$NEWEXP/index.json"
OLDEXP_SHOWN=$(cd -- "$OLDEXP" && pwd -P)
run_purge PURGE --purge-expired > "$FAKE_HOME/oldexp.log"
OLDEXP_RC=$RC
why=""
[ "$OLDEXP_RC" -ne 0 ] || why="exit status 0"
[ -e "$OLDEXP/index.json" ] || why="${why:+$why; }the old export's index.json was deleted"
[ -e "$OLDEXP/$MANIFEST_NAME" ] || why="${why:+$why; }the old export's manifest was deleted"
tr -d '\r' < "$FAKE_HOME/oldexp.log" | sed 's/^[[:space:]]*//' | grep -qxF -- "$OLDEXP_SHOWN" \
  || why="${why:+$why; }no output line names $OLDEXP_SHOWN"
grep -q "older version of this tool" "$FAKE_HOME/oldexp.log" || why="${why:+$why; }the reason was not printed"
[ ! -e "$NEWEXP" ] || why="${why:+$why; }the valid expired export beside it was not deleted"
if grep -q "Done\." "$FAKE_HOME/oldexp.log"; then why="${why:+$why; }it printed Done."; fi
verdict "--purge-expired names a pre-1.9.4 export, keeps it, exits non-zero, and still deletes the valid one" "$why"
rm -rf -- "$OLDEXP" "$NEWEXP"

# 20. The list is checked again right before the delete: a manifest replaced by a pre-1.9.4 one while the prompt
#     waits deletes nothing.
SWAPPED="$FAKE_HOME/swap/2026-06-01"
mkmanifest "$SWAPPED" 86400 index.json
echo "[]" > "$SWAPPED/index.json"
LOG="$FAKE_HOME/prompt-swap.log"
: > "$LOG"
{
  for _ in $(seq 100); do grep -q "Type PURGE" "$LOG" && break; sleep 0.1; done
  mkoldmanifest "$SWAPPED" 86400
  echo PURGE
} | HOME="$FAKE_HOME" script -q -f -e -c "bash '$EXPORT_SH' --purge -o '$SWAPPED'" "$LOG" >/dev/null 2>&1
why=""
[ -e "$SWAPPED/index.json" ] || why="index.json was deleted"
grep -q "Type PURGE" "$LOG" || why="${why:+$why; }the prompt never appeared, so the re-check was not reached"
grep -q "older version of this tool" "$LOG" || why="${why:+$why; }no refusal after the prompt"
verdict "re-checks the list after PURGE: a manifest swapped for a pre-1.9.4 one meanwhile deletes nothing" "$why"

# 21-24. A list outside the shape the relay writes refuses the whole purge, and nothing is deleted.
BADUP="$FAKE_HOME/bad/up"
mkmanifest "$BADUP" 86400 index.json ../outside.txt
echo "[]" > "$BADUP/index.json"
echo "keep me" > "$FAKE_HOME/bad/outside.txt"
expect_refused "refuses a list naming ../outside.txt and deletes nothing" "$BADUP" "never writes" \
  "$FAKE_HOME/bad/outside.txt"

BADNOTE="$FAKE_HOME/bad/notes"
mkmanifest "$BADNOTE" 86400 index.json notes.txt
echo "[]" > "$BADNOTE/index.json"
echo "mine" > "$BADNOTE/notes.txt"
expect_refused "refuses a list naming notes.txt, a name the relay never writes, and deletes nothing" \
  "$BADNOTE" "never writes"

# As a write interrupted mid-list leaves it: the last name is there, the closing bracket is not.
CUT="$FAKE_HOME/bad/cut"
mkmanifest "$CUT" 86400 index.json summary.md
echo "[]" > "$CUT/index.json"
echo "# s" > "$CUT/summary.md"
head -n 11 "$CUT/$MANIFEST_NAME" > "$FAKE_HOME/cut.tmp" && mv "$FAKE_HOME/cut.tmp" "$CUT/$MANIFEST_NAME"
expect_refused "refuses a list cut short (no closing bracket) and deletes nothing" "$CUT" "cut short"

TWICE="$FAKE_HOME/bad/twice"
mkdir -p "$TWICE"
echo "[]" > "$TWICE/index.json"
printf '{\n  "format": "chatgpt-export-manifest/1",\n  "files": [],\n  "files": [\n    "index.json"\n  ]\n}' \
  > "$TWICE/$MANIFEST_NAME"
expect_refused "refuses a manifest holding a second list and deletes nothing" "$TWICE" "second list"

# 25. A listed name that is a symlink is neither followed nor deleted: the link and its target both stay, while the
#     regular file listed beside it goes.
LINKED="$FAKE_HOME/Documents/linked"
mkmanifest "$LINKED" 86400 index.json summary.md
echo "[]" > "$LINKED/index.json"
echo "keep me" > "$FAKE_HOME/victim-summary.md"
ln -s "$FAKE_HOME/victim-summary.md" "$LINKED/summary.md"
run_purge PURGE --purge -o "$LINKED" > "$FAKE_HOME/linked.log"
why=""
[ "$(cat "$FAKE_HOME/victim-summary.md" 2>/dev/null)" = "keep me" ] || why="the link target was deleted or changed"
[ -L "$LINKED/summary.md" ] || why="${why:+$why; }the symlink itself was deleted"
[ ! -e "$LINKED/index.json" ] || why="${why:+$why; }the listed index.json beside it was not deleted"
grep -q "symbolic link" "$FAKE_HOME/linked.log" || why="${why:+$why; }it did not say it left a symlink alone"
verdict "leaves a listed name that is a symlink alone, link and target, and deletes the rest" "$why"

# 26. A conversations/ that is a symlink is not followed: the file it leads to stays, though the manifest lists
#     conversations/c1.json.
CONVLINK="$FAKE_HOME/Documents/convlink"
ELSEWHERE="$FAKE_HOME/elsewhere"
mkdir -p "$ELSEWHERE"
echo "{}" > "$ELSEWHERE/c1.json"
mkmanifest "$CONVLINK" 86400 conversations/c1.json
ln -s "$ELSEWHERE" "$CONVLINK/conversations"
run_purge PURGE --purge -o "$CONVLINK" > "$FAKE_HOME/convlink.log"
why=""
[ -e "$ELSEWHERE/c1.json" ] || why="the file behind the conversations/ link was deleted"
[ -L "$CONVLINK/conversations" ] || why="${why:+$why; }the conversations/ symlink itself was deleted"
grep -q "symbolic link" "$FAKE_HOME/convlink.log" || why="${why:+$why; }it did not say it left the link alone"
verdict "follows no conversations/ symlink: the file it leads to stays" "$why"

# ---------------------------------------------------------------- 1.9.6: no symbolic link inside home
# 1.9.5 resolved the path and judged only where it landed, so a link inside home that leads to an export inside home
# passed, and PURGE deleted the folder it leads to. Cases 27-30 must refuse before the prompt and delete nothing.

# 27. a) The last component is a link: ~/link -> ~/exports/2026-12-25. The refusal names the real path to use.
LA="$FAKE_HOME/exports/2026-12-25"
mkmanifest "$LA" 86400 index.json
echo "[]" > "$LA/index.json"
ln -s "$LA" "$FAKE_HOME/link"
LA_SHOWN=$(cd -- "$LA" && pwd -P)
expect_refused "a) refuses ~/link -> ~/exports/<date> (the last component is a link) before the prompt, and names the real path" \
  "$LA" "-o \"$LA_SHOWN\"" "" "$FAKE_HOME/link"

# 28. b) A parent folder below home is a link: ~/linkdir -> ~/exports, target ~/linkdir/2026-12-26.
LB="$FAKE_HOME/exports/2026-12-26"
mkmanifest "$LB" 86400 index.json
echo "[]" > "$LB/index.json"
ln -s "$FAKE_HOME/exports" "$FAKE_HOME/linkdir"
expect_refused "b) refuses ~/linkdir/<date> with ~/linkdir -> ~/exports (a parent is a link) before the prompt" \
  "$LB" "symbolic link inside your home directory" "" "$FAKE_HOME/linkdir/2026-12-26"

# 29. A link outside home that leads to an export inside it.
LO_DIR=$(mktemp -d)
LO="$FAKE_HOME/exports/2026-12-27"
mkmanifest "$LO" 86400 index.json
echo "[]" > "$LO/index.json"
ln -s "$LO" "$LO_DIR/into-home"
expect_refused "refuses a link outside home that leads to an export inside it, before the prompt" \
  "$LO" "leads into your home directory" "" "$LO_DIR/into-home"
rm -rf -- "$LO_DIR"

# 30. --purge-expired refuses to run when the folder it scans is reached through a link inside home
#     (~/.local/share -> ~/data/share here), and deletes nothing.
PE="$FAKE_HOME/pe-home"
PEX="$PE/data/share/chatgpt-export/2025-01-01"
mkmanifest "$PEX" -86400 index.json
echo "[]" > "$PEX/index.json"
mkdir -p "$PE/.local"
ln -s "$PE/data/share" "$PE/.local/share"
PURGE_HOME="$PE" run_purge PURGE --purge-expired > "$FAKE_HOME/pe.log"
why=""
[ "$RC" -ne 0 ] || why="exit status 0"
[ -e "$PEX/index.json" ] || why="${why:+$why; }the expired export behind the link was deleted"
grep -q "symbolic link inside your home directory" "$FAKE_HOME/pe.log" || why="${why:+$why; }the refusal did not name the link"
if grep -q "Type PURGE" "$FAKE_HOME/pe.log"; then why="${why:+$why; }it asked for PURGE first"; fi
verdict "--purge-expired refuses an export folder reached through a link inside home, and deletes nothing" "$why"

# 31-33. c) A home that is itself a link (HOME=.../home-link -> .../real-home) keeps working: --purge without -o,
#        --purge -o through $HOME, and --purge-expired each delete their export.
CR="$FAKE_HOME/c/real-home"
CL="$FAKE_HOME/c/home-link"
mkdir -p "$CR"
ln -s "$CR" "$CL"
C1="$CR/.local/share/chatgpt-export/$(date -u +%Y-%m-%d)"
mkmanifest "$C1" 86400 index.json
echo "[]" > "$C1/index.json"
PURGE_HOME="$CL" run_purge PURGE --purge >/dev/null
check "c) a home that is a link: --purge without -o deletes the export in the default folder" gone "$C1"
C2="$CR/exports/2026-12-25"
mkmanifest "$C2" 86400 index.json
echo "[]" > "$C2/index.json"
PURGE_HOME="$CL" run_purge PURGE --purge -o "$CL/exports/2026-12-25" >/dev/null
check "c) a home that is a link: --purge -o \$HOME/exports/<date> deletes the export" gone "$C2"
C3="$CR/.local/share/chatgpt-export/2025-01-01"
mkmanifest "$C3" -86400 index.json
echo "[]" > "$C3/index.json"
PURGE_HOME="$CL" run_purge PURGE --purge-expired >/dev/null
check "c) a home that is a link: --purge-expired deletes an expired export" gone "$C3"

# 34. --purge-expired refuses to run when ~/.local/share/chatgpt-export is itself a link inside home
#     (-> ~/elsewhere here), and deletes nothing. 1.9.5 listed ~/elsewhere/<date> and deleted it after PURGE.
PE2="$FAKE_HOME/pe2-home"
PE2X="$PE2/elsewhere/2020-01-01"
mkmanifest "$PE2X" -86400 index.json
echo "[]" > "$PE2X/index.json"
mkdir -p "$PE2/.local/share"
ln -s "$PE2/elsewhere" "$PE2/.local/share/chatgpt-export"
PURGE_HOME="$PE2" run_purge PURGE --purge-expired > "$FAKE_HOME/pe2.log"
why=""
[ "$RC" -ne 0 ] || why="exit status 0"
[ -e "$PE2X/index.json" ] || why="${why:+$why; }the expired export behind the link was deleted"
grep -q "symbolic link inside your home directory" "$FAKE_HOME/pe2.log" || why="${why:+$why; }the refusal did not name the link"
if grep -q "Type PURGE" "$FAKE_HOME/pe2.log"; then why="${why:+$why; }it asked for PURGE first"; fi
verdict "--purge-expired refuses when its export folder is itself a link inside home, and deletes nothing" "$why"

# 35-36. A /proc/self name resolves to a different place in each process. realpath, run once for the
#        whole path, lands on the export behind ~/plink; a walk that resolves /proc/self on its own
#        lands on a process that has already exited. Both spellings must refuse before the prompt
#        (review u21: d4e41be1864 let them through). Skipped where /proc/self is missing.
PL="$FAKE_HOME/exports/2026-12-28"
mkmanifest "$PL" 86400 index.json
echo "[]" > "$PL/index.json"
ln -s "$PL" "$FAKE_HOME/plink"
PC="$FAKE_HOME/exports/2026-12-29"
mkmanifest "$PC" 86400 index.json
echo "[]" > "$PC/index.json"
ln -s "$PC" "$FAKE_HOME/pclink"
if [ -e /proc/self/root ] && [ -e /proc/self/cwd ]; then
  expect_refused "refuses -o /proc/self/root\$HOME/plink (a link inside home, reached through /proc/self) before the prompt" \
    "$PL" "one folder at a time" "" "/proc/self/root$FAKE_HOME/plink"
  _pc_before=$(cd -- "$PC" && find . | LC_ALL=C sort)
  (cd -- "$FAKE_HOME" && run_purge PURGE --purge -o /proc/self/cwd/pclink > "$FAKE_HOME/pc.log"; echo "$RC" > "$FAKE_HOME/pc.rc")
  why=""
  [ "$(cat "$FAKE_HOME/pc.rc")" != 0 ] || why="exit status 0"
  [ "$_pc_before" = "$(cd -- "$PC" 2>/dev/null && find . | LC_ALL=C sort)" ] || why="${why:+$why; }something in the export was deleted"
  grep -q "one folder at a time" "$FAKE_HOME/pc.log" || why="${why:+$why; }the refusal did not say why"
  if grep -q "Type PURGE" "$FAKE_HOME/pc.log"; then why="${why:+$why; }it asked for PURGE first"; fi
  verdict "refuses -o /proc/self/cwd/pclink typed from home, before the prompt" "$why"
else
  echo "  ⏭  /proc/self spellings: skipped (no /proc/self here)"
fi

# 37. "Inside home" is decided by inode, not by spelling. Through a bind-mounted view of home, a link
#     inside home that leads to home itself was taken for a link elsewhere (review u21: d4e41be1864),
#     and PURGE deleted the export behind it. The other letter case on a case-insensitive file system
#     spells home another way in the same manner. Needs an unprivileged mount namespace
#     (unshare -rm); skipped without one.
BH="$FAKE_HOME/bm-home"
BX="$BH/exports/2026-12-30"
mkmanifest "$BX" 86400 index.json
echo "[]" > "$BX/index.json"
ln -s "$BH" "$BH/homelink"
BV=$(mktemp -d)
if unshare -rm true 2>/dev/null; then
  _bm_before=$(cd -- "$BX" && find . | LC_ALL=C sort)
  printf 'PURGE\n' | unshare -rm sh -c 'mount --bind "$1" "$2" && HOME="$1" script -q -e -c "bash \"$3\" --purge -o \"$2/homelink/exports/2026-12-30\"" /dev/null' \
    sh "$BH" "$BV" "$EXPORT_SH" > "$FAKE_HOME/bm.log" 2>&1
  bm_rc=$?
  why=""
  [ "$bm_rc" -ne 0 ] || why="exit status 0"
  [ "$_bm_before" = "$(cd -- "$BX" 2>/dev/null && find . | LC_ALL=C sort)" ] || why="${why:+$why; }something in the export was deleted"
  grep -q "symbolic link inside your home directory" "$FAKE_HOME/bm.log" || why="${why:+$why; }the refusal did not name the link"
  if grep -q "Type PURGE" "$FAKE_HOME/bm.log"; then why="${why:+$why; }it asked for PURGE first"; fi
  verdict "refuses a link inside home that leads to home, typed through a bind-mounted view of home" "$why"
else
  echo "  ⏭  a bind-mounted view of home: skipped (no unprivileged mount namespace)"
fi
rmdir -- "$BV" 2>/dev/null

# 38. A relative -o is read from the folder you are really in (pwd -P), not from $PWD, which comes
#     from the environment. Typed from a folder entered through a link, the path itself crosses no
#     link, so purge works.
RL="$FAKE_HOME/rexports/2026-12-31"
mkmanifest "$RL" 86400 index.json
echo "[]" > "$RL/index.json"
ln -s "$FAKE_HOME/rexports" "$FAKE_HOME/rlink"
(cd -- "$FAKE_HOME/rlink" && export PWD && run_purge PURGE --purge -o 2026-12-31 > "$FAKE_HOME/rl.log"; echo "$RC" > "$FAKE_HOME/rl.rc")
why=""
[ "$(cat "$FAKE_HOME/rl.rc")" = 0 ] || why="exit status $(cat "$FAKE_HOME/rl.rc")"
[ ! -e "$RL" ] || why="${why:+$why; }the export is still there"
verdict "a relative -o typed from a folder entered through a link reads the real folder and purges it" "$why"

# ---------------------------------------------------------------- relay round trip (d1-d4)
# The real relay (export-conversations.ts) writes an export with a stub for the browser (two conversations, no
# network), then --purge deletes what it wrote. This is what proves the relay's `files` list and the bash parser
# agree. Node 22 runs the TypeScript as is; older releases need --experimental-strip-types, and a node that can
# run neither is a skip.
RT_SKIP=""
command -v node >/dev/null 2>&1 || RT_SKIP="node is not installed"
if [ -z "$RT_SKIP" ]; then
  NODE_TS=""
  if node --experimental-strip-types -e '' >/dev/null 2>&1; then NODE_TS="--experimental-strip-types"; fi
  RELAY_DRIVER="$FAKE_HOME/relay-driver.mjs"
  cat > "$RELAY_DRIVER" <<'JS'
// One export through the real relay for purge-selftest.sh: a stub browser, two conversations, no network.
// Usage: node relay-driver.mjs <path to export-conversations.ts> <output dir> index|full
import { pathToFileURL } from "node:url";

const [relayPath, outputDir, mode] = process.argv.slice(2);
let relay;
try {
  relay = await import(pathToFileURL(relayPath).href);
} catch (err) {
  // This node cannot load TypeScript: the caller reports a skip, not a pass.
  if (err?.code === "ERR_UNKNOWN_FILE_EXTENSION") process.exit(77);
  throw err;
}
const ITEMS = [
  { id: "c1", title: "First thread", create_time: 1, update_time: 2 },
  { id: "c2", title: "Second thread", create_time: 3, update_time: 4 },
];
const browserEvaluate = async (js) => {
  if (js.includes("conversations?offset")) {
    return JSON.stringify({ items: ITEMS, total: ITEMS.length, limit: 100, offset: 0 });
  }
  const item = ITEMS.find((c) => js.includes(`/conversation/${c.id}'`)) ?? ITEMS[0];
  return JSON.stringify({
    id: item.id,
    title: item.title,
    create_time: item.create_time,
    update_time: item.update_time,
    current_node: "m1",
    mapping: {
      m1: {
        id: "m1",
        message: {
          id: "m1",
          author: { role: "user" },
          create_time: 1,
          content: { content_type: "text", parts: [`hello from ${item.id}`] },
        },
        parent: null,
        children: [],
      },
    },
  });
};
const result = await relay.exportChatGPTConversations({
  browserEvaluate,
  confirmed: true,
  outputDir,
  indexOnly: mode === "index",
});
if (result.errors.length > 0) {
  console.error(result.errors.join("\n"));
  process.exit(1);
}
JS
  relay_export() {
    # $1 = output dir, $2 = index|full. Its output goes to relay.log, shown if a round-trip case fails.
    # shellcheck disable=SC2086 # NODE_TS is empty or a single flag
    HOME="$FAKE_HOME" node $NODE_TS "$RELAY_DRIVER" "$HERE/export-conversations.ts" "$1" "$2" \
      >> "$FAKE_HOME/relay.log" 2>&1
  }
  # d1 runs first: it is also the probe for a node that cannot run TypeScript.
  D1="$FAKE_HOME/Documents/reused"
  mkdir -p "$D1"
  echo "my own summary" > "$D1/summary.md"
  echo "my notes" > "$D1/notes.txt"
  relay_export "$D1" index; rc=$?
  if [ "$rc" -eq 77 ]; then RT_SKIP="this node ($(node --version)) cannot run TypeScript"; fi
fi
if [ -n "$RT_SKIP" ]; then
  echo "  ⏭  relay round trip d1-d4: skipped, $RT_SKIP"
else
  RT_FAIL_BEFORE=$FAIL

  # d1. Index-only into a folder of yours that already holds your summary.md and notes.txt.
  why=""
  [ "$rc" -eq 0 ] || why="the export failed (exit $rc)"
  listed "$D1" index.json || why="${why:+$why; }its manifest does not list index.json"
  if listed "$D1" summary.md; then why="${why:+$why; }its manifest lists summary.md, which it never wrote"; fi
  run_purge PURGE --purge -o "$D1" >/dev/null
  [ ! -e "$D1/index.json" ] || why="${why:+$why; }index.json is still there"
  [ ! -e "$D1/$MANIFEST_NAME" ] || why="${why:+$why; }the manifest is still there"
  [ "$(cat "$D1/summary.md" 2>/dev/null)" = "my own summary" ] || why="${why:+$why; }your summary.md is gone or changed"
  [ -e "$D1/notes.txt" ] || why="${why:+$why; }notes.txt is gone"
  verdict "relay round trip, index-only into a folder of yours: purge takes index.json and the manifest, your summary.md and notes.txt stay" "$why"

  # d2. Full export into a new folder: every file it wrote is on the list, and purge leaves nothing behind.
  D2="$FAKE_HOME/rt/fresh"
  relay_export "$D2" full; rc=$?
  why=""
  [ "$rc" -eq 0 ] || why="the export failed (exit $rc)"
  n=0
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    n=$((n + 1))
    listed "$D2" "$f" || why="${why:+$why; }its manifest does not list $f"
  done <<EOF
$(cd -- "$D2" 2>/dev/null && find . -type f ! -name "$MANIFEST_NAME" | sed 's|^\./||' | LC_ALL=C sort)
EOF
  [ "$n" -eq 6 ] || why="${why:+$why; }expected 6 files from a full export of 2 conversations, found $n"
  run_purge PURGE --purge -o "$D2" >/dev/null
  [ ! -e "$D2" ] || why="${why:+$why; }the folder is still there"
  verdict "relay round trip, full export into a new folder: all 6 files it wrote are listed, and purge removes the folder" "$why"

  # d3. A full export, then an index-only one into the same folder: the second carries the first one's list.
  D3="$FAKE_HOME/rt/twice"
  relay_export "$D3" full; rc=$?
  relay_export "$D3" index; rc2=$?
  why=""
  { [ "$rc" -eq 0 ] && [ "$rc2" -eq 0 ]; } || why="an export failed (exits $rc, $rc2)"
  for f in conversations/c1.json conversations/c2_second-thread.md summary.md; do
    listed "$D3" "$f" || why="${why:+$why; }the second export's manifest dropped the first export's $f"
  done
  run_purge PURGE --purge -o "$D3" >/dev/null
  [ ! -e "$D3/conversations" ] || why="${why:+$why; }the first export's conversation files are still there"
  [ ! -e "$D3" ] || why="${why:+$why; }the folder is still there"
  verdict "relay round trip, a second export into the same folder: purge still removes the first export's files" "$why"

  # d4. An export that aborts half-way still leaves the list of what it wrote. A symlink planted at
  #     conversations/c2.json stops it after c1's files are written; c2.json was never written, so it is not listed,
  #     and purge takes c1's files while the link and its target stay.
  D4="$FAKE_HOME/rt/aborted"
  mkdir -p "$D4/conversations"
  echo "keep me" > "$FAKE_HOME/victim-c2.json"
  ln -s "$FAKE_HOME/victim-c2.json" "$D4/conversations/c2.json"
  relay_export "$D4" full; rc=$?
  why=""
  [ "$rc" -ne 0 ] || why="the export did not abort at the planted link"
  for f in index.json conversations/c1.json conversations/c1_first-thread.md; do
    listed "$D4" "$f" || why="${why:+$why; }the aborted export's manifest does not list $f"
  done
  if listed "$D4" conversations/c2.json; then why="${why:+$why; }it lists conversations/c2.json, which it never wrote"; fi
  run_purge PURGE --purge -o "$D4" >/dev/null
  [ ! -e "$D4/conversations/c1.json" ] || why="${why:+$why; }conversations/c1.json is still there"
  [ -L "$D4/conversations/c2.json" ] || why="${why:+$why; }the planted link was deleted"
  [ "$(cat "$FAKE_HOME/victim-c2.json" 2>/dev/null)" = "keep me" ] || why="${why:+$why; }the link target changed"
  verdict "relay round trip, an export that aborts half-way still lists what it wrote, and purge takes exactly that" "$why"

  if [ "$FAIL" -ne "$RT_FAIL_BEFORE" ]; then
    echo "      relay output:"
    tail -n 20 "$FAKE_HOME/relay.log" | sed 's/^/        /'
  fi
fi

echo ""
echo "passed: $PASS   failed: $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
