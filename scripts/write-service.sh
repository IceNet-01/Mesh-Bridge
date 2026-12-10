#!/bin/bash
# Write the Mesh Bridge systemd unit from deploy/mesh-bridge.service.in.
#
#   scripts/write-service.sh --print                      # show the unit, change nothing
#   sudo scripts/write-service.sh                         # write /etc/systemd/system/mesh-bridge.service
#   sudo scripts/write-service.sh --port 8888 --serial-ports /dev/serial/by-id/usb-...-if00
#
# Options: --user U (default: $SUDO_USER or the current user), --port P (default 8888),
#          --node /abs/path/to/node (default: the user's nvm/PATH node), --serial-ports LIST,
#          --print (write the unit to stdout instead of /etc/systemd/system).
#
# Checks before writing: Node is 20 or newer, and it can load the native modules in
# node_modules (serialport). A mismatch is what crash-looped the tower in 2026: the unit ran
# /usr/bin/npm with system Node 18 while node_modules were built by nvm's Node 22.
set -euo pipefail

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$INSTALL_DIR/deploy/mesh-bridge.service.in"
UNIT_FILE="/etc/systemd/system/mesh-bridge.service"

SERVICE_USER="${SUDO_USER:-$(id -un)}"
PORT=8888
NODE_BIN=""
SERIAL_PORTS=""
PRINT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --user) SERVICE_USER="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --node) NODE_BIN="$2"; shift 2 ;;
    --serial-ports) SERIAL_PORTS="$2"; shift 2 ;;
    --print) PRINT=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
USER_HOME="$(getent passwd "$SERVICE_USER" | cut -d: -f6)"

# Run a command as the service user (no sudo needed when we already are that user)
as_user() {
  if [ "$(id -un)" = "$SERVICE_USER" ]; then bash -c "$1"; else sudo -u "$SERVICE_USER" -H bash -c "$1"; fi
}

# The Node the service user gets: nvm's default if nvm is installed, else the first on PATH
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(as_user 'export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1; command -v node || true')"
fi
if [ -z "$NODE_BIN" ]; then
  echo "ERROR: no node found for user $SERVICE_USER. Install Node 20+ (e.g. nvm install 22) or pass --node." >&2
  exit 1
fi
NODE_BIN="$(readlink -f "$NODE_BIN")"

NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "ERROR: $NODE_BIN is Node $("$NODE_BIN" -v); Mesh Bridge needs Node 20 or newer." >&2
  exit 1
fi

if [ ! -d "$INSTALL_DIR/node_modules" ]; then
  echo "ERROR: $INSTALL_DIR/node_modules is missing. Run 'npm install' as $SERVICE_USER first." >&2
  exit 1
fi

# The native modules must load with exactly this Node. serialport uses N-API and loads on any
# recent Node; the Bluetooth module (@abandonware/bluetooth-hci-socket) is built for one Node
# ABI, and that is the one that failed on the tower (NODE_MODULE_VERSION mismatch).
NATIVE_CHECK="await import('serialport');"
if [ -d "$INSTALL_DIR/node_modules/@abandonware/bluetooth-hci-socket" ]; then
  NATIVE_CHECK="$NATIVE_CHECK (await import('module')).createRequire(process.cwd() + '/')('@abandonware/bluetooth-hci-socket');"
fi
if ! as_user "cd '$INSTALL_DIR' && '$NODE_BIN' --input-type=module -e \"$NATIVE_CHECK\"" >/dev/null 2>&1; then
  echo "ERROR: $NODE_BIN can't load the native modules in node_modules (built for another Node)." >&2
  echo "       Fix: as $SERVICE_USER run:  cd $INSTALL_DIR && PATH=$(dirname "$NODE_BIN"):\$PATH npm rebuild" >&2
  exit 1
fi

if [ -n "$SERIAL_PORTS" ]; then
  SERIAL_PORTS_LINE="Environment=BRIDGE_SERIAL_PORTS=$SERIAL_PORTS"
else
  SERIAL_PORTS_LINE="#Environment=BRIDGE_SERIAL_PORTS=/dev/serial/by-id/usb-...-if00"
fi

UNIT="$(sed \
  -e "s|@USER@|$SERVICE_USER|g" \
  -e "s|@GROUP@|$SERVICE_GROUP|g" \
  -e "s|@INSTALL_DIR@|$INSTALL_DIR|g" \
  -e "s|@PORT@|$PORT|g" \
  -e "s|@NODE@|$NODE_BIN|g" \
  -e "s|@SERIAL_PORTS_LINE@|$SERIAL_PORTS_LINE|g" \
  "$TEMPLATE")"

if [ "$PRINT" = 1 ]; then
  printf '%s\n' "$UNIT"
  exit 0
fi

if [ "$EUID" -ne 0 ]; then
  echo "ERROR: writing $UNIT_FILE needs root: run with sudo (or use --print)." >&2
  exit 1
fi

if [ -f "$UNIT_FILE" ]; then
  cp "$UNIT_FILE" "$UNIT_FILE.bak-$(date +%Y%m%d-%H%M%S)"
  echo "Backed up the existing unit next to it (.bak-<date>)."
fi
printf '%s\n' "$UNIT" > "$UNIT_FILE"
systemctl daemon-reload
echo "Wrote $UNIT_FILE (Node $("$NODE_BIN" -v) at $NODE_BIN, port $PORT, user $SERVICE_USER)."
