#!/bin/bash
# ChatGPT Export — local maintenance tool (purge, expiry, destination vetting)
#
# Usage: ./export.sh --purge [-o OUTPUT_DIR]
#        ./export.sh --purge-expired
#        ./export.sh --check-dest DIR
#
# THIS SCRIPT DOES NOT FETCH ANYTHING AND HANDLES NO CREDENTIAL.
#
# Exporting is done by the two user-driven paths, both of which reuse the session your browser
# already holds and read no token, no cookie jar and no credential file:
#
#   scripts/export-conversations.ts   browser relay — the agent drives your attached tab
#   scripts/bookmarklet.js            you paste it into the console on chatgpt.com yourself
#
# No script in this package reads, stores, forwards or replays a credential of any kind.
#
# What is left here is the cleanup half for the relay exporter: it writes a manifest into every
# export it makes, listing every file it wrote there, so that --purge can validate the export later
# and delete exactly those files. The bookmarklet writes no manifest; its single download is
# deleted by hand.
#
# OFF SWITCH: this script exits immediately, before any file write or delete, if
# CHATGPT_EXPORT_DISABLE=1 is set or ~/.openclaw/chatgpt-export.disabled exists.

set -e

MANIFEST_NAME=".chatgpt-export-manifest.json"
MANIFEST_FORMAT="chatgpt-export-manifest/1"
EXPORT_ROOT="$HOME/.local/share/chatgpt-export"

# ---------------------------------------------------------------- off switch
if [ "${CHATGPT_EXPORT_DISABLE:-}" = "1" ] || [ -e "$HOME/.openclaw/chatgpt-export.disabled" ]; then
  echo "⛔ ChatGPT export is disabled (CHATGPT_EXPORT_DISABLE=1, or ~/.openclaw/chatgpt-export.disabled in your home)."
  echo "   Nothing was fetched, nothing was written and nothing was deleted."
  exit 0
fi

# ---------------------------------------------------------------- arguments
OUTPUT_DIR=""
PURGE=0
PURGE_EXPIRED=0
CHECK_DEST=""

usage() {
  cat <<'EOF'
Usage: ./export.sh --purge [-o OUTPUT_DIR]
       ./export.sh --purge-expired
       ./export.sh --check-dest DIR

This script does NOT export and handles NO credential. To export, use one of the two
user-driven paths, which read no token at all:

  scripts/export-conversations.ts   browser relay (the agent drives your attached tab)
  scripts/bookmarklet.js            paste into the console on chatgpt.com yourself

  -o, --output DIR   Which export directory --purge should act on.
                     Default: $HOME/.local/share/chatgpt-export/<today's date in UTC>, the
                     folder the relay exporter writes when it is given no outputDir.
  --purge            Delete ONE export: the files this tool wrote in the exact -o directory
                     (default: today's). Validated, typed confirmation, interactive only. See below.
  --purge-expired    The same for every export under $HOME/.local/share/chatgpt-export whose
                     manifest expiry has passed. Same validation, one typed confirmation.
  --check-dest DIR   Report whether DIR is an acceptable export destination and exit. Writes
                     nothing. Resolves symlinks first, so a link pointing into a git repo,
                     outside your home or into a known sync client's folder (Dropbox and the
                     like) is rejected on what it actually resolves to rather than on how the
                     path is spelled. Sync folders are known by name only.

--purge acts only on a directory that: canonicalizes successfully; is a strict descendant of the
canonical $HOME at least two levels deep; is reached through no symbolic link inside your home,
nor through a link elsewhere that leads to a folder inside it (a link to your home itself, as when
$HOME is one, is fine); and contains a .chatgpt-export-manifest.json in this tool's format (the
format is checked, not who wrote the file). "Your home" here means the folder itself, also when
the path spells it another way (the other letter case on macOS, a bind mount of your home); a
folder inside your home that is mounted at a second place is not recognised, so do not purge
through one. A path that cannot be followed one folder at a time (through /proc/self, say) is
refused. In that directory it deletes only the files the manifest lists as written by this tool
(index.json, summary.md, conversations/<id>.json and conversations/<id>_<title>.md), regular files
only and never through a symlink, then conversations/ and the directory if they are left empty, the
manifest last.
Anything else stays, an index.json or summary.md of yours included. An export made before 1.9.4
has no such list: --purge refuses it and deletes nothing, and --purge-expired names it and exits 1.
Look inside and delete it by hand. A list that is cut short or names anything else is refused the
same way. --purge-expired refuses to run when $HOME/.local/share/chatgpt-export is reached through
such a link, and skips any entry in it that is a link.
--purge never derives a parent directory, never touches $HOME or /, and refuses to run
non-interactively. It removes local copies only — your ChatGPT account is untouched.

There is no --allow-unsafe-dest. It was removed in 1.9.1: an override that lets a plaintext copy
of your entire chat history be written into a synced folder or a git repo is not a guardrail.

Off switch: CHATGPT_EXPORT_DISABLE=1, or touch ~/.openclaw/chatgpt-export.disabled
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -o|--output) OUTPUT_DIR="$2"; shift 2 ;;
    --purge) PURGE=1; shift ;;
    --purge-expired) PURGE_EXPIRED=1; shift ;;
    --check-dest) CHECK_DEST="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    --token-mode|--allow-unsafe-dest)
      echo "❌ $1 was removed in 1.9.1 and does nothing." >&2
      echo "" >&2
      if [ "$1" = "--token-mode" ]; then
        echo "   This package no longer reads, stores or replays a ChatGPT bearer token." >&2
        echo "   Export through a path that reuses the session your browser already holds:" >&2
        echo "     scripts/export-conversations.ts   (browser relay)" >&2
        echo "     scripts/bookmarklet.js            (paste into the console yourself)" >&2
      else
        echo "   Exports are plaintext copies of everything you have ever typed into ChatGPT." >&2
        echo "   There is no supported way to write one into a synced folder or a git repo." >&2
        echo "   Pick a local, non-synced destination instead." >&2
      fi
      exit 1 ;;
    --full|--index-only|--limit|--redact|--expire-days|--dry-run|--yes|-y)
      echo "❌ $1 belonged to the removed token path and does nothing here." >&2
      echo "   Export with scripts/export-conversations.ts or scripts/bookmarklet.js." >&2
      exit 1 ;;
    *)
      echo "Unknown argument: $1"
      echo ""
      echo "If you were passing an access token here: this package no longer accepts one"
      echo "anywhere, in any form. Use the browser-relay or bookmarklet path instead."
      echo ""
      usage
      exit 1 ;;
  esac
done

# HOME must be an absolute path (fixed 1.9.5). Every check below resolves $HOME with realpath, which
# reads a relative name against the current folder: with HOME=rel or HOME=. the current folder
# counted as home, so --check-dest approved, and --purge / --purge-expired offered to delete,
# folders outside the real home.
case "$HOME" in
  /*) : ;;
  *)
    echo "❌ \$HOME is not an absolute path ('$HOME'). Set it to your home directory and run again." >&2
    echo "   Nothing was checked, written or deleted." >&2
    exit 1 ;;
esac

# The relay exporter names its default folder with the UTC date (export-conversations.ts:
# new Date().toISOString()), so this default is the UTC date too. The local date aimed --purge at
# another day's folder for the hours of each day when the two dates differ.
OUTPUT_DIR="${OUTPUT_DIR:-$EXPORT_ROOT/$(date -u +%Y-%m-%d)}"


# ---------------------------------------------------------------- path validation helpers
#
# Every destructive operation goes through canonicalize_under_home() and marker_ok(). Nothing
# is deleted on the strength of a string comparison against an unresolved path: a symlink
# anywhere in the chain would make that a lie.

canonicalize() {
  # Resolve a path fully. Prints the canonical path, or fails.
  if command -v realpath >/dev/null 2>&1; then
    realpath -- "$1" 2>/dev/null
  else
    # readlink -f is the portable-enough fallback; both resolve every component.
    readlink -f -- "$1" 2>/dev/null
  fi
}

canonicalize_under_home() {
  # Echoes the canonical path if it is a safe deletion candidate, else fails with a reason.
  _cand="$1"
  _home_real=$(canonicalize "$HOME") || { echo "❌ Cannot canonicalize \$HOME." >&2; return 1; }
  _target_real=$(canonicalize "$_cand") || { echo "❌ Cannot canonicalize '$_cand' — refusing to delete." >&2; return 1; }
  [ -n "$_target_real" ] || { echo "❌ Empty canonical path for '$_cand' — refusing to delete." >&2; return 1; }

  case "$_target_real" in
    "" | "/" ) echo "❌ Refusing to delete '$_target_real'." >&2; return 1 ;;
  esac
  if [ "$_target_real" = "$_home_real" ]; then
    echo "❌ Refusing to delete your home directory." >&2; return 1
  fi
  # Strict descendant of the CANONICAL home. This is what catches symlink redirection at any
  # component, which `[ -L "$dir" ]` alone (final component only) would miss.
  case "$_target_real" in
    "$_home_real"/*) : ;;
    *) echo "❌ Refusing to delete outside your home directory: $_target_real" >&2; return 1 ;;
  esac
  # At least two levels below home, so a stray -o can never aim this at ~/Documents.
  _rel="${_target_real#"$_home_real"/}"
  case "$_rel" in
    */*) : ;;
    *) echo "❌ Refusing to delete '$_target_real' — an export directory is at least two levels below \$HOME." >&2; return 1 ;;
  esac
  if [ ! -d "$_target_real" ]; then
    echo "❌ Not a directory: $_target_real" >&2; return 1
  fi
  printf '%s\n' "$_target_real"
}

inside_home() {
  # Returns 0 if folder $1, or a folder above it in the path as written, is the home folder $2 by
  # device and inode. That sees home under another spelling (a case-insensitive file system, a bind
  # mount of home itself), not a folder below home that is mounted a second time elsewhere.
  _ki=$1
  case "$_ki" in
    /*) : ;;
    *) return 1 ;;
  esac
  while :; do
    [ "$_ki" -ef "$2" ] && return 0
    case "$_ki" in
      /) return 1 ;;
    esac
    _ki=${_ki%/*}
    [ -n "$_ki" ] || _ki=/
  done
}

link_objection() {
  # Echoes an objection and returns 0 if the path, as given, is reached through a symbolic link that
  # sits inside the canonical home ($2), or through a link elsewhere that leads to a folder inside
  # it (fixed 1.9.6). canonicalize_under_home judges only where a path lands, so a link inside home
  # that leads to an export inside home passed it. A link to the home itself (HOME=/x/home-link), or
  # to a folder above it, is how home is reached and stays fine. "Inside" is decided by inode
  # on the path as written (inside_home). A relative path is read from the current folder
  # as it really is (pwd -P), so no environment variable is read. '.' is skipped and '..' climbs
  # from the folder actually reached, as the kernel does. Every folder on the way must exist, and the
  # walk must end on the folder realpath reaches: a name such as /proc/self resolves to a different
  # place in every process, so a walk that cannot follow it refuses. Returns 1, silent, when no such
  # link is on the way.
  _kp="$1"
  _kh="$2"
  [ -n "$_kh" ] || { echo "your home directory could not be resolved"; return 0; }
  case "$_kp" in
    /*) : ;;
    *)
      _kw=$(pwd -P) || { echo "the current folder could not be resolved"; return 0; }
      _kp="$_kw/$_kp" ;;
  esac
  _kc=/
  _krest=${_kp#/}
  while [ -n "$_krest" ]; do
    case "$_krest" in
      */*) _kn=${_krest%%/*}; _krest=${_krest#*/} ;;
      *) _kn=$_krest; _krest="" ;;
    esac
    case "$_kn" in
      "" | .) continue ;;
      ..)
        _kc=${_kc%/*}
        [ -n "$_kc" ] || _kc=/
        continue ;;
    esac
    _ke="${_kc%/}/$_kn"
    if [ -L "$_ke" ]; then
      if inside_home "$_kc" "$_kh"; then
        echo "$_ke is a symbolic link inside your home directory"
        return 0
      fi
      _kc=$(canonicalize "$_ke") || { echo "$_ke is a symbolic link that cannot be resolved"; return 0; }
      if [ ! "$_kc" -ef "$_kh" ] && inside_home "$_kc" "$_kh"; then
        echo "$_ke is a symbolic link that leads into your home directory ($_kc)"
        return 0
      fi
    elif [ -e "$_ke" ]; then
      _kc=$_ke
    else
      echo "$_ke cannot be followed one folder at a time"
      return 0
    fi
  done
  _kr=$(canonicalize "$_kp") || { echo "$_kp cannot be resolved"; return 0; }
  [ "$_kc" -ef "$_kr" ] || { echo "$_kp leads somewhere else when followed one folder at a time"; return 0; }
  return 1
}

marker_ok() {
  # The directory must carry a manifest THIS tool wrote. An arbitrary index.json found somewhere
  # underneath is not proof of ownership, so it is not accepted.
  _m="$1/$MANIFEST_NAME"
  [ -f "$_m" ] || return 1
  [ -L "$_m" ] && return 1
  grep -q "\"format\"[[:space:]]*:[[:space:]]*\"$MANIFEST_FORMAT\"" "$_m" 2>/dev/null || return 1
  return 0
}

manifest_expiry() {
  sed -n 's/.*"expires_at_epoch"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$1/$MANIFEST_NAME" 2>/dev/null | head -n 1
}

# The relay lists every file it wrote in the manifest's `files` key, and that list is all --purge
# deletes. It is read strictly, in plain bash, in the one shape JSON.stringify(manifest, null, 2)
# gives it: a line `  "files": []`, or `  "files": [`, one `    "<name>",` per line (the last
# without the comma) and `  ]`. Every name must be one the relay writes. Anything else, such as a
# list cut short by an interrupted write, a second list or any other name, refuses the whole
# purge. Keep these names in step with RECORDED_NAME in export-conversations.ts.
NAME_CHAR='[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]'
NAME_JSON_RE='^conversations/'"$NAME_CHAR"'{1,128}\.json$'
NAME_MD_RE='^conversations/'"$NAME_CHAR"'{1,200}\.md$'
LIST_ITEM_RE='^    "([^"]*)"(,?)$'

manifest_files() {
  # $1 = an export directory that passed marker_ok. Deletes nothing. Returns 0 with MANIFEST_FILES
  # (one name per line) and MANIFEST_COUNT set, or 1 with the reason in MANIFEST_WHY.
  _mf="$1/$MANIFEST_NAME"
  MANIFEST_FILES=""
  MANIFEST_COUNT=0
  MANIFEST_WHY=""
  if [ -L "$_mf" ] || [ ! -f "$_mf" ]; then
    MANIFEST_WHY="its manifest is not a regular file"
    return 1
  fi
  _state=before   # before -> open (after "[") -> more (after a comma) | last -> closed
  _ln=0
  while IFS= read -r _line || [ -n "$_line" ]; do
    _ln=$((_ln + 1))
    case "$_state" in
      before)
        case "$_line" in
          '  "files": []' | '  "files": [],') _state=closed ;;
          '  "files": [') _state=open ;;
          *'"files"'*)
            MANIFEST_WHY="its list of written files is not in the shape this tool writes (line $_ln)"
            return 1 ;;
        esac ;;
      open | more)
        if [[ $_line =~ $LIST_ITEM_RE ]]; then
          _name=${BASH_REMATCH[1]}
          _comma=${BASH_REMATCH[2]}
        else
          MANIFEST_WHY="its list of written files is not in the shape this tool writes (line $_ln)"
          return 1
        fi
        case "$_name" in
          index.json | summary.md) : ;;
          *)
            if ! [[ $_name =~ $NAME_JSON_RE ]] && ! [[ $_name =~ $NAME_MD_RE ]]; then
              MANIFEST_WHY="it lists a file name this tool never writes (line $_ln)"
              return 1
            fi ;;
        esac
        MANIFEST_FILES="$MANIFEST_FILES$_name
"
        MANIFEST_COUNT=$((MANIFEST_COUNT + 1))
        if [ -n "$_comma" ]; then _state=more; else _state=last; fi ;;
      last)
        case "$_line" in
          '  ]' | '  ],') _state=closed ;;
          *)
            MANIFEST_WHY="its list of written files does not close where it should (line $_ln)"
            return 1 ;;
        esac ;;
      closed)
        case "$_line" in
          *'"files"'*)
            MANIFEST_WHY="it holds a second list of written files (line $_ln)"
            return 1 ;;
        esac ;;
    esac
  done < "$_mf"
  case "$_state" in
    closed) return 0 ;;
    before)
      MANIFEST_WHY="it was made by an older version of this tool (before 1.9.4) that did not record which files it wrote"
      return 1 ;;
    *)
      MANIFEST_WHY="its list of written files is cut short, as an interrupted write leaves it"
      return 1 ;;
  esac
}

refuse_list() {
  # $1 = an export directory whose list did not pass manifest_files.
  echo "❌ Refusing to delete anything in $1:" >&2
  echo "   $MANIFEST_WHY." >&2
  echo "   Nothing was deleted. Look inside and delete what you no longer want by hand." >&2
}

purge_validated_dir() {
  # Re-validates from scratch and deletes. Called only after the human has typed PURGE, and it
  # re-checks everything immediately before `rm` so a directory swapped in after the first
  # check (a TOCTOU race) is still rejected. $1 is the canonical path the human was shown.
  _d="$1"
  _final=$(canonicalize_under_home "$_d") || return 1
  # A link swapped in can lead to another export, which passes every other check.
  if [ "$_final" != "$_d" ]; then
    echo "❌ '$_d' now leads to '$_final' — refusing to delete it." >&2
    return 1
  fi
  if ! marker_ok "$_final"; then
    echo "❌ '$_final' has no $MANIFEST_NAME written by this tool — refusing to delete it." >&2
    return 1
  fi
  # Only the files the manifest lists as written by this tool are deleted: the relay also accepts a
  # directory that already existed, and anything else in there belongs to the user, even an
  # index.json or summary.md. Nothing is deleted or followed through a symlink. The manifest goes
  # last, so a delete that failed half-way can be run again.
  if ! manifest_files "$_final"; then
    refuse_list "$_final"
    return 1
  fi
  _convs="$_final/conversations"
  _convs_link=0
  if [ -L "$_convs" ]; then _convs_link=1; fi
  _convs_listed=0
  _failed=0
  while IFS= read -r _n; do
    [ -n "$_n" ] || continue
    case "$_n" in
      conversations/*)
        _convs_listed=1
        # A conversations/ that is a symlink is not followed: nothing listed in it is touched.
        [ "$_convs_link" -eq 0 ] || continue ;;
    esac
    _p="$_final/$_n"
    if [ -L "$_p" ]; then
      echo "   ⚠  Not deleted: $_p is a symbolic link, and a link is never followed."
    elif [ ! -e "$_p" ]; then
      :
    elif [ ! -f "$_p" ]; then
      echo "   ⚠  Not deleted: $_p is not a regular file."
    else
      rm -f -- "$_p" || _failed=1
    fi
  done <<EOF
$MANIFEST_FILES
EOF
  if [ "$_convs_link" -eq 1 ] && [ "$_convs_listed" -eq 1 ]; then
    echo "   ⚠  Not deleted: $_convs is a symbolic link, so nothing listed in it was touched."
  fi
  [ "$_failed" -eq 0 ] || return 1
  if [ -d "$_convs" ] && [ ! -L "$_convs" ]; then
    rmdir -- "$_convs" 2>/dev/null || :
  fi
  rm -f -- "$_final/$MANIFEST_NAME" || return 1
  if rmdir -- "$_final" 2>/dev/null; then
    echo "   🗑  Deleted $_final"
  else
    echo "   🗑  Deleted the export in $_final"
    echo "   The directory stays. It still holds entries this purge did not delete:"
    ls -A -- "$_final" | head -n 5 | sed 's/^/      /'
  fi
  return 0
}

# ---------------------------------------------------------------- --purge
if [ "$PURGE" -eq 1 ]; then
  if [ ! -t 0 ]; then
    echo "❌ Refusing to purge non-interactively." >&2
    exit 1
  fi
  # The target is the EXACT export directory. No parent is ever derived from it.
  if [ ! -e "$OUTPUT_DIR" ]; then
    echo "Nothing to delete: $OUTPUT_DIR does not exist."
    exit 0
  fi
  TARGET=$(canonicalize_under_home "$OUTPUT_DIR") || exit 1
  # No symbolic link on the way inside home (fixed 1.9.6). canonicalize_under_home judges only where
  # the path lands, so ~/link -> ~/exports/<date> and ~/linkdir/<date> passed and PURGE deleted the
  # folder the link leads to, while the help said a purge target is not reached through a symlink.
  # purge_validated_dir needs no such check: it acts on the canonical path, and a link swapped into
  # it later makes that path stop resolving to itself, which it refuses.
  HOME_REAL=$(canonicalize "$HOME") || HOME_REAL=""
  if WHY=$(link_objection "$OUTPUT_DIR" "$HOME_REAL"); then
    echo "❌ Refusing to purge $OUTPUT_DIR: $WHY." >&2
    echo "   --purge follows no symbolic link inside your home directory: the path you give is the folder it acts on." >&2
    echo "   If you mean the export that link leads to, name it by its real path:" >&2
    echo "     ./scripts/export.sh --purge -o \"$TARGET\"" >&2
    echo "   Nothing was deleted." >&2
    exit 1
  fi
  if ! marker_ok "$TARGET"; then
    echo "❌ '$TARGET' contains no $MANIFEST_NAME written by this tool." >&2
    echo "   Refusing to delete a directory this tool did not create." >&2
    exit 1
  fi
  # The list of written files is checked before anyone is asked to type PURGE, and again right
  # before the delete. An export made before 1.9.4 has none and is refused here.
  if ! manifest_files "$TARGET"; then
    refuse_list "$TARGET"
    exit 1
  fi
  echo "This will permanently delete the export in:"
  echo "    $TARGET"
  echo "    files its manifest lists as written by this tool: $MANIFEST_COUNT"
  echo "    Anything else in the directory stays, and then so does the directory."
  printf "Type PURGE to confirm: " >&2
  read -r _c
  if [ "$_c" != "PURGE" ]; then
    echo "Aborted. Nothing was deleted."
    exit 1
  fi
  purge_validated_dir "$TARGET" || exit 1
  echo "Done. This removed LOCAL copies only — your ChatGPT account is untouched."
  exit 0
fi

# ---------------------------------------------------------------- --purge-expired
if [ "$PURGE_EXPIRED" -eq 1 ]; then
  if [ ! -t 0 ]; then
    echo "❌ Refusing to purge non-interactively." >&2
    exit 1
  fi
  if [ ! -d "$EXPORT_ROOT" ]; then
    echo "Nothing to do: $EXPORT_ROOT does not exist."
    exit 0
  fi
  # The rule of --purge (fixed 1.9.6): no symbolic link on the way inside home. A link on the way to
  # this folder refuses the whole run here; an entry in it that is a link is skipped below.
  HOME_REAL=$(canonicalize "$HOME") || HOME_REAL=""
  if WHY=$(link_objection "$EXPORT_ROOT" "$HOME_REAL"); then
    echo "❌ Refusing to run --purge-expired: $WHY." >&2
    echo "   It follows no symbolic link inside your home directory. Nothing was deleted." >&2
    echo "   Purge each export by its real path instead: ./scripts/export.sh --purge -o <dir>" >&2
    exit 1
  fi
  NOW=$(date +%s)
  EXPIRED=""
  REFUSED=""
  for d in "$EXPORT_ROOT"/*; do
    [ -d "$d" ] || continue
    [ -L "$d" ] && continue
    marker_ok "$d" || continue
    d=$(canonicalize_under_home "$d") || continue
    exp=$(manifest_expiry "$d")
    [ -n "$exp" ] || continue
    [ "$NOW" -ge "$exp" ] || continue
    # An export whose list of written files does not pass (one made before 1.9.4 has none) is
    # never deleted here: it is named with the reason, and the run exits 1 after the others.
    if manifest_files "$d"; then
      EXPIRED="$EXPIRED$d
"
    else
      REFUSED="$REFUSED    $d
      $MANIFEST_WHY.
"
    fi
  done
  if [ -n "$REFUSED" ]; then
    echo "These expired exports will NOT be deleted. Look inside each and delete it by hand:" >&2
    printf '%s' "$REFUSED" >&2
  fi
  if [ -z "$EXPIRED" ]; then
    if [ -n "$REFUSED" ]; then
      echo "Nothing was deleted." >&2
      exit 1
    fi
    echo "No expired exports under $EXPORT_ROOT."
    exit 0
  fi
  echo "These exports are past the expiry recorded in their own manifest. The files this tool wrote"
  echo "in each will be deleted:"
  printf '%s' "$EXPIRED" | while IFS= read -r d; do
    [ -n "$d" ] || continue
    printf '    %s' "$d"
    du -sh -- "$d" 2>/dev/null | awk '{printf "  (%s)", $1}'
    printf '\n'
  done
  printf "Type PURGE to delete them: " >&2
  read -r _c
  if [ "$_c" != "PURGE" ]; then
    echo "Aborted. Nothing was deleted."
    exit 1
  fi
  # The loop reads a here-document, not a pipe. A pipe runs it in a subshell, so a failure noted
  # there never reached the exit status: a failed delete printed Done. and exited 0.
  FAILED=""
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    purge_validated_dir "$d" || FAILED="$FAILED$d
"
  done <<EOF
$EXPIRED
EOF
  if [ -n "$FAILED" ]; then
    echo "❌ Could not delete these expired exports (the errors above say why):" >&2
    printf '%s' "$FAILED" | sed 's/^/    /' >&2
    echo "   Fix that and run --purge-expired again. Only LOCAL copies are ever removed — your ChatGPT account is untouched." >&2
  fi
  if [ -n "$REFUSED" ]; then
    echo "❌ These expired exports were left in place. Look inside each and delete it by hand:" >&2
    printf '%s' "$REFUSED" >&2
  fi
  if [ -n "$FAILED" ] || [ -n "$REFUSED" ]; then
    exit 1
  fi
  echo "Done. This removed LOCAL copies only — your ChatGPT account is untouched."
  exit 0
fi

# ---------------------------------------------------------------- destination safety
# An export is a plaintext copy of everything you have ever typed into ChatGPT. Writing it into
# a folder a sync client is watching hands that copy to a cloud you were not thinking about,
# and writing it into a git repo is how it ends up pushed.
#
# CANONICAL, NOT LITERAL (fixed 1.9.1). This check used to test the path as written. That meant
# ~/exports passed every test while being a symlink to ~/Dropbox/exports: the literal string
# starts with $HOME and contains no sync marker, so all three guards agreed on a path that was
# never the path being written to. Every check below now runs against the CANONICAL destination,
# resolved through symlinks at every component, and compares against the CANONICAL home.
#
# The destination usually does not exist yet, so canonicalize_dest resolves the deepest ancestor
# that DOES exist and re-attaches the remaining tail. That is what closes the hole: the symlink
# is always in the part that exists.

canonicalize_dest() {
  # Print the fully-resolved form of a path that may not exist yet. Fails if it is not absolute
  # or if the existing part of it cannot be resolved.
  _d="$1"
  [ -n "$_d" ] || return 1
  case "$_d" in
    /*) : ;;
    *) return 1 ;;
  esac
  # The tail below is re-attached as text, so a '.' or '..' in it would never be resolved
  # (fixed 1.9.5). dest_objection refuses such a path first; this keeps any other caller honest.
  case "$_d/" in
    */./* | */../*) return 1 ;;
  esac
  # Walk up to the deepest component that exists on disk. A symlink counts as existing even when
  # its target does not (fixed 1.9.5): test -e follows the link, so a dangling one was taken for a
  # missing folder and its name re-attached as text, and the check approved a path that leads
  # wherever the link points. Now the link is resolved below, or the path is refused.
  _existing="$_d"
  while [ ! -e "$_existing" ] && [ ! -L "$_existing" ] && [ "$_existing" != "/" ]; do
    _parent="${_existing%/*}"
    [ -n "$_parent" ] || _parent="/"
    [ "$_parent" = "$_existing" ] && break
    _existing="$_parent"
  done
  _real=$(canonicalize "$_existing") || return 1
  [ -n "$_real" ] || return 1
  if [ "$_existing" = "$_d" ]; then
    printf '%s\n' "$_real"
    return 0
  fi
  _tail="${_d#"$_existing"}"
  _tail="${_tail#/}"
  case "$_real" in
    /) printf '/%s\n' "$_tail" ;;
    *) printf '%s/%s\n' "$_real" "$_tail" ;;
  esac
}

dest_objection() {
  # Echoes a human-readable objection and returns 0 if the destination is NOT acceptable.
  # Returns 1 (with no output) if it is fine.
  _d="$1"
  case "$_d" in
    /*) : ;;
    *) echo "the destination must be an absolute path"; return 0 ;;
  esac
  # No '.' or '..' component in the path as written (fixed 1.9.5). canonicalize_dest resolves
  # only the part that exists and re-attaches the rest as text, so a '..' in that rest was never
  # resolved: $HOME/nope/../../../outside/x passed every check below while it means /outside/x.
  # Such a path is refused here, before anything resolves, creates or approves it.
  case "$_d/" in
    */./* | */../*)
      echo "its path contains a '.' or '..' component ($_d); write the destination out in full, without them"
      return 0 ;;
  esac

  _canon=$(canonicalize_dest "$_d") || {
    echo "its path could not be resolved"; return 0
  }
  _home_real=$(canonicalize "$HOME") || {
    echo "your home directory could not be resolved"; return 0
  }

  # Sync markers, tested on the RESOLVED path. A symlink named "exports" pointing into Dropbox
  # is caught here even though the name gives nothing away.
  case "$_canon" in
    *Dropbox*|*"Google Drive"*|*GoogleDrive*|*OneDrive*|*iCloud*|*"Mobile Documents"*|*Nextcloud*|*ownCloud*|*Syncthing*|*pCloud*|*MEGA*|*Yandex.Disk*)
      echo "it resolves to what looks like a synced folder ($_canon)"; return 0 ;;
  esac

  # Containment in the CANONICAL home, so a symlinked ancestor cannot smuggle the export out.
  if [ "$_canon" = "$_home_real" ]; then
    echo "it resolves to your home directory itself ($_canon)"; return 0
  fi
  case "$_canon" in
    "$_home_real"/*) : ;;
    *) echo "it resolves to a location outside your home directory ($_canon)"; return 0 ;;
  esac

  # Git probe on the RESOLVED path, every ancestor up to AND INCLUDING / (fixed 1.9.4). It used to
  # stop at the canonical home, so a repository rooted at home (~/.git, a dotfiles repo) or above
  # it was never seen and the export landed in its working tree. Containment ran first, so this
  # walk covers the destination's ancestors under home, home itself and every folder above it.
  # -e, not -d: a .git FILE (a worktree, a submodule) marks a working tree just as well.
  _probe="$_canon"
  while [ -n "$_probe" ]; do
    if [ -e "${_probe%/}/.git" ]; then
      if [ "$_probe" = "$_home_real" ]; then
        echo "it resolves to a path inside a git repository rooted at your home directory ($_probe): every folder under it is in that repository"
      else
        case "$_probe" in
          "$_home_real"/*) echo "it resolves to a path inside a git repository ($_probe)" ;;
          *) echo "it resolves to a path inside a git repository rooted above your home directory ($_probe): every folder under your home is in that repository" ;;
        esac
      fi
      return 0
    fi
    [ "$_probe" = "/" ] && break
    _parent="${_probe%/*}"
    [ -n "$_parent" ] || _parent="/"
    [ "$_parent" = "$_probe" ] && break
    _probe="$_parent"
  done

  return 1
}

if [ -n "$CHECK_DEST" ]; then
  if OBJECTION=$(dest_objection "$CHECK_DEST"); then
    echo "❌ Not an acceptable export destination — $OBJECTION." >&2
    case "$OBJECTION" in
      *"git repository rooted at your home directory"*|*"git repository rooted above your home directory"*)
        # Every folder under home is in that repository, the default included, so "pick another
        # folder in your home" would send the user round in circles.
        echo "   No folder under your home can pass while that repository is there, the default" >&2
        echo "   $EXPORT_ROOT/<date> included." >&2
        echo "   There is no override, and a .gitignore entry does not change this check." >&2
        ;;
      *)
        echo "   Pick a local, non-synced directory inside your home, outside any git repo." >&2
        echo "   The default is $EXPORT_ROOT/<date>." >&2
        ;;
    esac
    exit 1
  fi
  RESOLVED=$(canonicalize_dest "$CHECK_DEST")
  echo "✅ Acceptable export destination."
  echo "   As written : $CHECK_DEST"
  echo "   Resolves to: $RESOLVED"
  echo "   Nothing was written. This command only inspects the path."
  exit 0
fi

# ---------------------------------------------------------------- no export path here
echo "This script does not export. It handles no token and fetches nothing."
echo ""
echo "Export using a path that reuses the session your browser already holds:"
echo "  scripts/export-conversations.ts   browser relay, driven by the agent"
echo "  scripts/bookmarklet.js            paste into the console on chatgpt.com yourself"
echo ""
echo "This script's own jobs:"
echo "  ./export.sh --purge -o DIR    validated delete of one export"
echo "  ./export.sh --purge-expired   delete the expired exports in the default location"
echo "  ./export.sh --check-dest DIR  vet a destination (resolves symlinks; writes nothing)"
exit 1
