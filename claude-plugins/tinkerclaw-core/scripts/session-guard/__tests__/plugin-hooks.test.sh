#!/bin/bash
# The session guards as tinkerclaw-core runs them (2026-11-21, when they moved into the public plugin).
# Run: bash claude-plugins/tinkerclaw-core/scripts/session-guard/__tests__/plugin-hooks.test.sh
#
# Covers what the per-guard tests do not: hooks.json names files that exist, the Stop hook's verdicts,
# the ORCA nudge firing once per session even when two copies of the plugin run it, and the ownership
# ledger following OPENCLAW_STATE_DIR.
set -u
G="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$G/../.." && pwd)"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1 -- $2"; fail=1; }

echo "=== hooks.json: every session-guard command names a file that exists ==="
missing=$(CLAUDE_PLUGIN_ROOT="$ROOT" python3 -I -c '
import json, os, re, sys
root = os.environ["CLAUDE_PLUGIN_ROOT"]
h = json.load(open(os.path.join(root, "hooks", "hooks.json")))["hooks"]
n = 0
for ev, entries in h.items():
    for e in entries:
        for c in e["hooks"]:
            m = re.search(r"\$\{CLAUDE_PLUGIN_ROOT\}(/scripts/session-guard/[^\x22 ]+)", c["command"])
            if not m:
                continue
            n += 1
            if not os.path.isfile(root + m.group(1)):
                print(m.group(1))
if n != 11:
    print("expected 11 session-guard commands, found %d" % n)
')
[ -z "$missing" ] && ok "11 session-guard commands, all present" || bad "hooks.json paths" "$missing"

echo "=== Stop: a turn that ends on the bare sign-off is sent back ==="
stop() { python3 -I -c 'import json,sys; print(json.dumps({"hook_event_name":"Stop","last_assistant_message":sys.argv[1],"stop_hook_active":sys.argv[2]=="1"}))' "$1" "${2:-0}" | python3 "$G/guard-no-empty-signoff.py"; }
out=$(stop "No response requested.")
case "$out" in *'"decision": "block"'*) ok "bare sign-off blocked" ;; *) bad "bare sign-off blocked" "$out" ;; esac
out=$(stop "  no response requested.  ")
case "$out" in *'"decision": "block"'*) ok "case and spaces ignored" ;; *) bad "case and spaces ignored" "$out" ;; esac
out=$(stop "Done: the three files are deleted. No response requested.")
[ -z "$out" ] && ok "a real answer that contains the phrase passes" || bad "real answer passes" "$out"
out=$(stop "No response requested." 1)
[ -z "$out" ] && ok "second pass (stop_hook_active) never loops" || bad "stop_hook_active" "$out"
# transcript fallback: no last_assistant_message, read the last assistant text from the JSONL
printf '%s\n' '{"type":"user","message":{"content":"tidy up please"}}' \
  '{"type":"assistant","message":{"content":[{"type":"text","text":"No response requested."}]}}' > "$T/t.jsonl"
out=$(python3 -I -c 'import json,sys; print(json.dumps({"hook_event_name":"Stop","transcript_path":sys.argv[1]}))' "$T/t.jsonl" | python3 "$G/guard-no-empty-signoff.py")
case "$out" in *'"decision": "block"'*) ok "transcript fallback blocks" ;; *) bad "transcript fallback" "$out" ;; esac

echo "=== ORCA nudge: once per session, also with two plugin copies ==="
nudge() { python3 -I -c 'import json,sys; print(json.dumps({"session_id":sys.argv[1],"tool_name":"Edit","tool_input":{"file_path":sys.argv[2]}}))' "$1" "$2" | TMPDIR="$T" bash "$G/orca-nudge.sh"; }
out=$(nudge s1 /x/a.ts)
[ -z "$out" ] && ok "one file: silent" || bad "one file silent" "$out"
out=$(nudge s1 /x/a.ts)
[ -z "$out" ] && ok "same file again: silent" || bad "same file silent" "$out"
out=$(nudge s1 /x/b.ts)
case "$out" in *'"additionalContext"'*"2 distinct files"*) ok "second file: one reminder" ;; *) bad "second file reminder" "$out" ;; esac
# a repo checkout: the plugin sits at claude-plugins/tinkerclaw-core, the workflow at skills/tinker-orca
R="$T/repo-copy"
mkdir -p "$R/claude-plugins/tinkerclaw-core/scripts/session-guard" "$R/skills/tinker-orca/scripts"
cp "$G/orca-nudge.sh" "$R/claude-plugins/tinkerclaw-core/scripts/session-guard/"
: > "$R/skills/tinker-orca/scripts/parallel-implement.workflow.js"
nudge_repo() { python3 -I -c 'import json,sys; print(json.dumps({"session_id":sys.argv[1],"tool_input":{"file_path":sys.argv[2]}}))' "$1" "$2" | TMPDIR="$T" bash "$R/claude-plugins/tinkerclaw-core/scripts/session-guard/orca-nudge.sh"; }
nudge_repo s4 /x/a.ts >/dev/null
out=$(nudge_repo s4 /x/b.ts)
case "$out" in *"scriptPath=$R/skills/tinker-orca/scripts/parallel-implement.workflow.js"*) ok "repo copy names the workflow by absolute path" ;; *) bad "repo copy workflow path" "$out" ;; esac
out=$(nudge s1 /x/c.ts)
[ -z "$out" ] && ok "third file: silent (once per session)" || bad "once per session" "$out"
# two copies racing on the same edit: exactly one reminder between them
nudge s2 /x/a.ts >/dev/null
( nudge s2 /x/b.ts > "$T/n1" & nudge s2 /x/b.ts > "$T/n2" & wait )
n=$(cat "$T/n1" "$T/n2" | grep -c additionalContext)
[ "$n" = 1 ] && ok "two concurrent copies: one reminder" || bad "two concurrent copies" "$n reminders"
# a marketplace copy has no repo beside it: it names the skill instead of a path
mkdir -p "$T/mkt/scripts/session-guard" && cp "$G/orca-nudge.sh" "$T/mkt/scripts/session-guard/"
nudge_mkt() { python3 -I -c 'import json,sys; print(json.dumps({"session_id":sys.argv[1],"tool_input":{"file_path":sys.argv[2]}}))' "$1" "$2" | TMPDIR="$T" bash "$T/mkt/scripts/session-guard/orca-nudge.sh"; }
nudge_mkt s3 /x/a.ts >/dev/null
out=$(nudge_mkt s3 /x/b.ts)
case "$out" in *"workflow of the tinker-orca skill"*) ok "marketplace copy names the skill" ;; *) bad "marketplace copy" "$out" ;; esac
out=$(printf 'not json' | TMPDIR="$T" bash "$G/orca-nudge.sh"; echo "rc=$?")
[ "$out" = "rc=0" ] && ok "bad payload: silent, exit 0" || bad "bad payload" "$out"
# 2026-12-23: the lists name the files a session edited; 127 sat in /tmp at 664, readable by the other shell account
nudge sess-P "$T/private.ts" >/dev/null; m=$(stat -c %a "$T/tinkerclaw-orca-nudge/sess-P.files" 2>&1)
[ "$m" = 600 ] && ok "state list is owner-only (600)" || bad "state list mode" "$m"

echo "=== ownership ledger follows OPENCLAW_STATE_DIR ==="
git init -q "$T/repo" && echo x > "$T/repo/a.ts"
python3 -I -c 'import json,sys; print(json.dumps({"session_id":"sess-S","tool_input":{"file_path":sys.argv[1]}}))' "$T/repo/a.ts" \
  | OPENCLAW_STATE_DIR="$T/state" HOME="$T/home" python3 "$G/record-file-ownership.py"
if [ -s "$T/state/data/session-file-ownership.jsonl" ] && [ ! -e "$T/home/.openclaw" ]; then ok "recorder writes under OPENCLAW_STATE_DIR"
else bad "recorder state dir" "$(ls -R "$T/state" "$T/home" 2>&1 | head -5)"; fi
out=$(OPENCLAW_STATE_DIR="$T/state" HOME="$T/home" python3 "$G/ownership.py" foreign "$T/repo" --session sess-S)
[ -z "$out" ] && ok "reader finds the row there (a.ts is mine)" || bad "reader state dir" "$out"
python3 -I -c 'import json,sys; print(json.dumps({"session_id":"sess-H","tool_input":{"file_path":sys.argv[1]}}))' "$T/repo/a.ts" \
  | env -u OPENCLAW_STATE_DIR HOME="$T/home" python3 "$G/record-file-ownership.py"
[ -s "$T/home/.openclaw/data/session-file-ownership.jsonl" ] && ok "unset: falls back to ~/.openclaw" || bad "default ledger path" "absent"

[ "$fail" = 0 ] && echo "ALL OK" || echo "FAILED"
exit "$fail"
