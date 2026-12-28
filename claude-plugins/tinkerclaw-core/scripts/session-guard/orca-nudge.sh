#!/usr/bin/env bash
# ORCA nudge — PreToolUse hook on Edit/Write.
# Once per session, when 2+ DISTINCT files have been edited, remind the model to DEFAULT to ORCA
# for independent multi-file work. Non-blocking. FAIL-SAFE: any error -> exit 0 (never disrupt a tool call).
#
# The workflow it names is this repo's skills/tinker-orca/scripts/parallel-implement.workflow.js when the
# plugin runs from a checkout of the repo; a marketplace copy of the plugin has no repo beside it, so it
# names the skill instead.
# A worker loads this plugin twice (the repo copy and the marketplace copy), so the once-per-session marker
# is taken with mkdir, which only one of two concurrent copies can win.
# The lists name the files a session edited, a confidential project's paths among them: owner-only
# (2026-12-23: 127 sat in /tmp/tinkerclaw-orca-nudge at 664, readable by the other shell account).
umask 077
input="$(cat 2>/dev/null)" || exit 0

sid="$(printf '%s' "$input" | python3 -c $'import sys,json\ntry:\n d=json.load(sys.stdin)\n print(d.get("session_id",""))\nexcept Exception:\n print("")' 2>/dev/null)"
fp="$(printf '%s' "$input" | python3 -c $'import sys,json\ntry:\n d=json.load(sys.stdin)\n print((d.get("tool_input") or {}).get("file_path",""))\nexcept Exception:\n print("")' 2>/dev/null)"
[ -n "$sid" ] && [ -n "$fp" ] || exit 0

dir="${TMPDIR:-/tmp}/tinkerclaw-orca-nudge"; mkdir -p "$dir" 2>/dev/null || exit 0
state="$dir/${sid}.files"; done="$dir/${sid}.done"
grep -qxF "$fp" "$state" 2>/dev/null || printf '%s\n' "$fp" >> "$state" 2>/dev/null
[ -e "$done" ] && exit 0

count="$(sort -u "$state" 2>/dev/null | wc -l | tr -d ' ')"
if [ "${count:-0}" -ge 2 ]; then
  mkdir "$done" 2>/dev/null || exit 0
  wf="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." 2>/dev/null && pwd)/skills/tinker-orca/scripts/parallel-implement.workflow.js"
  [ -f "$wf" ] || wf=""
  python3 - "$count" "$wf" <<'PY' 2>/dev/null || exit 0
import json, sys
n, wf = sys.argv[1], sys.argv[2]
where = ("Workflow scriptPath=" + wf) if wf else "the parallel-implement workflow of the tinker-orca skill"
msg = (
    f"ORCA reminder: {n} distinct files edited this session. If a set of files are INDEPENDENT (disjoint), "
    f"DEFAULT to ORCA instead of serial hand-edits — {where} "
    "(drafts patches in parallel, commits per-unit, never sweeps a parallel session's WIP; pass worktreePerAgent:true "
    "in a contended repo). Ignore this for single-file or tightly-coupled edits."
)
print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": msg}}))
PY
fi
exit 0
