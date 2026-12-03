#!/bin/bash
# Secret Keeper daemon v1: uninstall (root). Stops and removes the unit and the root-owned code copy in /opt/keeper.
# It NEVER deletes /var/lib/keeper (the vault: the only copy of every redacted value), /etc/keeper or the group.
# Usage: keeper-daemon-uninstall.sh
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 3; }
systemctl disable --now keeper.service 2>/dev/null || true
rm -f /etc/systemd/system/keeper.service
systemctl daemon-reload
rm -f /opt/keeper/keeperd.py /opt/keeper/detect.py /opt/keeper/rules/detectors.json /opt/keeper/bin/age
rmdir /opt/keeper/rules /opt/keeper/bin /opt/keeper 2>/dev/null || true
echo "keeper daemon removed; vault, config, catalogue, client token and group kept"
