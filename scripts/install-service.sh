#!/bin/bash
# `sudo npm run service:install`: installs the mesh-bridge systemd service.
#
# This used to install a second unit, meshtastic-bridge.service, from a template that ran
# /usr/bin/node on port 8080 and killed whatever held port 8080 before every start
# (cleanup-ports.sh). There is now one installer and one unit name: mesh-bridge.service.
# Optional: BRIDGE_PORT=<port> BRIDGE_SERIAL_PORTS=<by-id paths> sudo -E npm run service:install
set -e
INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec bash "$INSTALL_DIR/install-service.sh" "$@"
