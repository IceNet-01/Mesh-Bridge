#!/bin/bash
# Write the radio agent's systemd unit (mesh-radio-agent.service) from
# deploy/mesh-radio-agent.service.in.
#
#   scripts/write-agent-service.sh --serial /dev/serial/by-id/... --listen 192.168.1.10:4403 --allow 10.0.0.5 --print
#   sudo scripts/write-agent-service.sh --serial ... --listen ... --allow ...      # writes + daemon-reload
#   sudo systemctl enable --now mesh-radio-agent
#
# Options: --serial PATH (required), --listen ADDR:PORT (required; a LAN address, not 0.0.0.0),
#          --allow IP[,IP] (required), --user U, --node /abs/path/to/node, --print.
set -euo pipefail

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$INSTALL_DIR/deploy/mesh-radio-agent.service.in"
UNIT_FILE="/etc/systemd/system/mesh-radio-agent.service"
SERVICE_USER="${SUDO_USER:-$(id -un)}"
NODE_BIN=""; SERIAL=""; LISTEN=""; ALLOW=""; PRINT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --serial) SERIAL="$2"; shift 2 ;;
    --listen) LISTEN="$2"; shift 2 ;;
    --allow) ALLOW="$2"; shift 2 ;;
    --user) SERVICE_USER="$2"; shift 2 ;;
    --node) NODE_BIN="$2"; shift 2 ;;
    --print) PRINT=1; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

[ -n "$SERIAL" ] && [ -n "$LISTEN" ] && [ -n "$ALLOW" ] || { echo "ERROR: --serial, --listen and --allow are required" >&2; exit 2; }
case "$LISTEN" in 0.0.0.0:*|\[::\]:*|:::*) echo "ERROR: --listen must be one LAN address, not all interfaces" >&2; exit 2 ;; esac

SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
as_user() {
  if [ "$(id -un)" = "$SERVICE_USER" ]; then bash -c "$1"; else sudo -u "$SERVICE_USER" -H bash -c "$1"; fi
}
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(as_user 'export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1; command -v node || true')"
fi
[ -n "$NODE_BIN" ] || { echo "ERROR: no node found for $SERVICE_USER" >&2; exit 1; }
NODE_BIN="$(readlink -f "$NODE_BIN")"
if ! as_user "cd '$INSTALL_DIR' && '$NODE_BIN' --input-type=module -e \"await import('serialport')\"" >/dev/null 2>&1; then
  echo "ERROR: $NODE_BIN can't load serialport from $INSTALL_DIR/node_modules (run npm install / npm rebuild)" >&2
  exit 1
fi

UNIT="$(sed \
  -e "s|@USER@|$SERVICE_USER|g" \
  -e "s|@GROUP@|$SERVICE_GROUP|g" \
  -e "s|@INSTALL_DIR@|$INSTALL_DIR|g" \
  -e "s|@NODE@|$NODE_BIN|g" \
  -e "s|@SERIAL@|$SERIAL|g" \
  -e "s|@LISTEN@|$LISTEN|g" \
  -e "s|@ALLOW@|$ALLOW|g" \
  "$TEMPLATE")"

if [ "$PRINT" = 1 ]; then printf '%s\n' "$UNIT"; exit 0; fi
[ "$EUID" -eq 0 ] || { echo "ERROR: writing $UNIT_FILE needs root (or use --print)" >&2; exit 1; }
[ -f "$UNIT_FILE" ] && cp "$UNIT_FILE" "$UNIT_FILE.bak-$(date +%Y%m%d-%H%M%S)"
printf '%s\n' "$UNIT" > "$UNIT_FILE"
systemctl daemon-reload
echo "Wrote $UNIT_FILE. Start it with: sudo systemctl enable --now mesh-radio-agent"
