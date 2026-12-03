# Turn 19: the key keeper in the Pi's health gate. NOT installed by the worker: the master pastes this block into
# ~/.openclaw/workspace/scripts/cron-health-gate.sh right BEFORE the line "# ── Phase 1: Detect issues ──"
# (Phase 1 exits early when the cron jobs are healthy, so a check placed later would not run on a quiet day).
# Why: on 2026-11-29 the keeper crash-looped for 6 h 8 min and nothing said so. The gate runs every 3 minutes, so a
# down keeper reaches the agent within about 3 minutes plus one cooldown of 30 minutes between two alerts.
# It only reads: curl to /healthz, and the scrubber's last-pass.json for "since when". It never restarts the keeper
# (a root unit; a restart is root's, through keeper-config.py or systemctl).

# ── Phase 0d: the key keeper (turn 19) ──
KEEPER_ALERT_FILE="/tmp/cron-health-gate.keeper-alert"
kcode=$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:18921/healthz 2>/dev/null || true)
if [ "${kcode:-000}" != 200 ]; then
  ksince=$(python3 -I -c 'import json,os
try: print(json.load(open(os.path.expanduser("~/.local/state/keeper/last-pass.json"))).get("keeper_down_since") or "unknown")
except Exception: print("unknown")' 2>/dev/null || echo unknown)
  log "KEEPER DOWN since ${ksince} (healthz ${kcode:-000})"
  klast=$(cat "$KEEPER_ALERT_FILE" 2>/dev/null || echo 0)
  if [ $(( $(date +%s) - klast )) -ge 1800 ]; then
    date +%s > "$KEEPER_ALERT_FILE"
    heal_log "keeper down since ${ksince}: not healed here (a root unit); alert sent"
    openclaw agent -m "KEY KEEPER DOWN since ${ksince} (healthz ${kcode:-000}). Tell the architect in one line, then run: bash ~/src/tinkerclaw/scripts/keeper-status.sh. Do not edit /etc/keeper by hand; the fix is root's, through /opt/keeper/keeper-config.py or the backup it names." 2>>"$LOG_FILE" || log "WARNING: keeper alert failed"
  fi
else
  rm -f "$KEEPER_ALERT_FILE"
fi
