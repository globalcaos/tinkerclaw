#!/bin/bash
# PreToolUse(Bash) — on the gateway's own small machine, refuse a HEAVY command (a test suite or build, an ffmpeg
# re-encode, a render, a docker build or run, LaTeX, Blender/Unreal) and name the exact command that runs it on a
# bigger machine instead (offload, `minion test`, or a fenced long job).
#
# WHY (offload v2, 2026-12-08): the gateway's machine has 4 cores and serves every chat. Its event loop was blocked
# 30-42 % of each evening hour while chat workers ran heavy commands there, and the team machine beside it sat idle.
# Telling the agents to offload did not work; refusing with the replacement does, and the refusal stays visible in
# the transcript (a silent rewrite would hide where the command ran).
# WHAT IS HEAVY: not decided here. The classifier ($TC_HEAVY_CHECK, default
#   ~/.openclaw/workspace/scripts/pi-gov/heavy-check) reads ONE rules file (heavy-rules.json beside it), the same file
#   the gateway plugin tinkerclaw-heavy-guard reads for exec calls. It refuses only where its host registry (pigov's
#   state.json) names another machine with room, so on any other machine, or with the network down, nothing changes.
#   No classifier: this hook does nothing.
# ESCAPE: `# pi-only: <why>` anywhere in the command (the classifier's exemption).
# OFF: TC_HEAVY_GUARD=off in the environment, or the file ~/.openclaw/heavy-guard.off (TC_HEAVY_GUARD_OFF_FILE).
# FAIL OPEN: a classifier error, a 5 s timeout or any answer but "refuse" (exit 3) lets the command run.
# LOG: one line per refusal in ~/.openclaw/logs/heavy-guard.log (TC_HEAVY_GUARD_LOG).
# Exit 0 = allow, exit 2 = block (Claude Code's contract; stderr goes back to the model).
[ "${TC_HEAVY_GUARD:-}" = off ] && exit 0
[ -e "${TC_HEAVY_GUARD_OFF_FILE:-$HOME/.openclaw/heavy-guard.off}" ] && exit 0
HC="${TC_HEAVY_CHECK:-$HOME/.openclaw/workspace/scripts/pi-gov/heavy-check}"
[ -x "$HC" ] || exit 0
INPUT=$(cat)
# Prefilter: the rules file's own word list (plain words joined by |), so most calls never start the classifier.
RULES="${HEAVY_RULES:-$(dirname "$HC")/heavy-rules.json}"
PRE=$(command grep -o '"prefilter": *"[^"\\]*"' "$RULES" 2>/dev/null | head -1 | sed 's/^"prefilter": *"//; s/"$//')
if [ -n "$PRE" ]; then
  printf '%s' "$INPUT" | command grep -qE -- "$PRE" || exit 0
fi
OUT=$(printf '%s' "$INPUT" | timeout 5 "$HC" --stdin-json 2>/dev/null)
RC=$?
[ "$RC" = 3 ] && [ -n "$OUT" ] || exit 0
LOG="${TC_HEAVY_GUARD_LOG:-$HOME/.openclaw/logs/heavy-guard.log}"
{ mkdir -p "$(dirname "$LOG")" && printf '%s claude %s %s\n' "$(date '+%F %T')" "${CLAUDE_SESSION_ID:-${TC_SESSION_KEY:--}}" \
    "$(printf '%s' "$OUT" | head -1 | cut -c1-300)" >> "$LOG"; } 2>/dev/null
printf '%s\n' "$OUT" >&2
exit 2
