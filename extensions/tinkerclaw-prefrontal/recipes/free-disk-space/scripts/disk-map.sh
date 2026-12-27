#!/bin/bash
# What fills a disk and what grew, in ONE read-only call, on any host:
#   ssh <host> 'bash -s' < disk-map.sh        # or run locally: bash disk-map.sh
#   DAYS=8 PAR=4 LIMIT=150 ... (env overrides)
# Written 2026-12-26 after a survey of a 3.6 TB disk took 13 calls and 16 min (per-folder du, system du,
# 7-day growth per day, timeouts on one huge folder). It deletes and moves nothing.
# Output: free space; top home folders (one du each, in parallel, idle IO, LIMIT s each -> "TIMEOUT");
# system folders (sudo -n if allowed); GB written per day over DAYS days with the folders > 3 GB that day.
# Takes ~8 min on a 3.6 TB disk: run it as a background job, not in a foreground wait.
# Note: per-folder sizes count a hard-linked file once per folder, so they can add up to more than "used".
# Trap: never `pkill -f <pattern>` over ssh with the pattern in the same command line: it kills its own shell (exit 255).
set -u
export LC_ALL=C
DAYS=${DAYS:-8}; PAR=${PAR:-4}; LIMIT=${LIMIT:-150}
OUT=$(mktemp -d); trap 'rm -rf "$OUT"' EXIT
LOW="nice -n19 ionice -c3"
echo "== $(hostname) $(date '+%F %H:%M')"; df -h / | tail -1
find "$HOME" -mindepth 1 -maxdepth 1 -printf '%p\n' | grep -v "^$HOME/\.$" > "$OUT/dirs"
echo "== home folders (GB; TIMEOUT = over ${LIMIT}s)"
xargs -d '\n' -P"$PAR" -I{} sh -c "r=\$(timeout $LIMIT $LOW du -sx --block-size=1G -- \"{}\" 2>/dev/null | cut -f1); echo \"\${r:-TIMEOUT}\t{}\"" < "$OUT/dirs" \
  | sort -rn | awk -F'\t' '$1=="TIMEOUT" || $1+0>=5' | head -30
echo "== system folders (GB)"
S=""; sudo -n true 2>/dev/null && S="sudo -n"
for d in /usr /var /opt /srv /snap /tmp /usr/share/ollama /var/lib/docker /var/lib/containerd /var/log /swap.img; do
  [ -e "$d" ] && ( r=$(timeout "$LIMIT" $S $LOW du -sx --block-size=1G "$d" 2>/dev/null | cut -f1); printf '%s\t%s\n' "${r:-TIMEOUT}" "$d" ) &
done; wait
echo "== written in the last $DAYS days and still present (GB per day; folders > 3 GB that day)"
xargs -d '\n' -P"$PAR" -I{} sh -c "timeout $LIMIT $LOW find \"{}\" -xdev -type f -newermt '-$DAYS days' -printf '%TF\t%b\n' 2>/dev/null > \"$OUT/f.\$\$\" || [ \$? -ne 124 ] || echo \"growth TIMEOUT (undercounted): {}\" >&2; awk -v d=\"\$(basename \"{}\")\" -F'\t' '\$1 ~ /^20[0-9][0-9]-/ {a[\$1]+=\$2} END{for(k in a) printf \"%s\t%s\t%.1f\n\",k,d,a[k]*512/2^30}' \"$OUT/f.\$\$\"; rm -f \"$OUT/f.\$\$\"" < "$OUT/dirs" > "$OUT/days"
awk -F'\t' '{t[$1]+=$3; if($3>3) top[$1]=top[$1]" "$2"="$3} END{for(k in t) printf "%s %7.1f %s\n",k,t[k],top[k]}' "$OUT/days" | sort
awk -F'\t' '{s+=$3} END{printf "total %.0f GB in %d days\n", s, '"$DAYS"'}' "$OUT/days"
