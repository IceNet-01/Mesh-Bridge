# Production Deployment Guide

In production the bridge server serves both the web dashboard and the WebSocket API on one port,
**8888** by default (`BRIDGE_PORT`).

## Quick start

```bash
npm install
npm run build          # type check + build the dashboard into dist/
npm run production     # build, then start the server
# or just start it:  node bridge-server/index.mjs
```

The server then:
- serves the dashboard on `http://0.0.0.0:8888` and the WebSocket API on `ws://0.0.0.0:8888`
- auto-connects Meshtastic radios (`AUTO_CONNECT`, `BRIDGE_SERIAL_PORTS`)
- keeps its node database and message history in `bridge-server/data/`

## Access

- Locally: `http://localhost:8888`
- From other devices: `http://<server-ip>:8888` (the startup log lists the LAN URLs; `hostname -I` shows the IP)
- On a phone: open the URL and use *Add to Home Screen*

The dashboard finds the bridge on its own: it connects its WebSocket to the host and port it was
loaded from. A different bridge URL can be saved under System & Logs → Bridge Server.

## Deployment options

### Option 1: manual start (testing)

```bash
npm run build
BRIDGE_PORT=8888 node bridge-server/index.mjs
```

### Option 2: systemd service (recommended)

```bash
sudo npm run service:install        # = sudo ./install-service.sh
```

This writes `/etc/systemd/system/mesh-bridge.service` from `deploy/mesh-bridge.service.in`
(through `scripts/write-service.sh`), enables it and starts it. The unit:
- runs the service user's Node **by absolute path** (nvm's default Node if nvm is installed, otherwise the first `node` on PATH)
- restarts on failure every 30 s, and gives up after 5 failed starts in 10 minutes
- sets `BRIDGE_PORT` (default 8888) and, if given, `BRIDGE_SERIAL_PORTS`
- adds the `dialout` group for serial access and logs to the journal

Before writing the unit, `write-service.sh` checks that this Node is 20 or newer and can load the
native modules in `node_modules` (`serialport` and the ABI-specific Bluetooth module). A
mismatch (modules built by another Node version) stops the install with an `npm rebuild` hint
instead of producing a unit that crash-loops.

```bash
# Port and an allowlist of radios the server may open (stable /dev/serial/by-id/ paths)
sudo BRIDGE_PORT=8888 BRIDGE_SERIAL_PORTS=/dev/serial/by-id/usb-...-if00 ./install-service.sh

# Show the unit it would write, change nothing
scripts/write-service.sh --print

# Change the port or allowlist later (backs up the old unit, reloads systemd)
sudo scripts/write-service.sh --port 9080 --serial-ports /dev/serial/by-id/usb-...-if00
sudo systemctl restart mesh-bridge
```

`scripts/install.sh` does the whole setup (Node 22 via nvm if needed, `npm install`, build,
the same unit). Older versions installed a second unit named `meshtastic-bridge.service`; if
one is still on your system, remove it with `sudo systemctl disable --now meshtastic-bridge`
and delete `/etc/systemd/system/meshtastic-bridge.service`.

#### Service management

```bash
sudo npm run service:status      # systemctl status mesh-bridge
sudo npm run service:restart     # systemctl restart mesh-bridge
sudo npm run service:logs        # journalctl -u mesh-bridge -f
sudo npm run service:stop
sudo npm run service:start
sudo npm run service:enable      # start on boot
sudo npm run service:disable
sudo npm run service:uninstall
```

After a restart the radio is connected within a few seconds (log line
`configured: <name> (!<node id>)`); until then the dashboard shows 0/1 radios.

### Option 3: Docker

Not available yet.

## Port

Default **8888**. Set `BRIDGE_PORT` (in the unit: `sudo scripts/write-service.sh --port <port>`).
If the port is taken, the server tries 9080, 7080, 8765, 9090, 7777, 8889, 9081 in turn and logs
which one it used. Open the port in the firewall for LAN access:

```bash
sudo ufw allow 8888/tcp                                     # Ubuntu/Debian
sudo firewall-cmd --permanent --add-port=8888/tcp && sudo firewall-cmd --reload   # Fedora/RHEL
```

The server always listens on all interfaces (`0.0.0.0`). To keep it local-only, block the port
in the firewall.

## Radios

- **Allowlist:** with `BRIDGE_SERIAL_PORTS` set, the server opens only those ports: for auto-connect, for the Devices page and for manual connects. Use it when other software owns some serial devices (an RNode, a GPS, another radio).
- **Excluded ports:** Devices → Port Exclusion keeps the server away from listed ports. By-id paths keep matching after `ttyACM` numbers change.
- Auto-connect runs only on the server (every 30 s); dashboards never open radios.
- The service user needs the `dialout` group.

## Networked radios and the radio agent

- Radios reachable over TCP (WiFi/Ethernet Meshtastic, meshtasticd, the radio agent) go in `BRIDGE_TCP_RADIOS` / `tcpRadios`; the bridge connects them on start and reconnects every 30 s if they drop.
- **Radio agent** (`agent/radio-agent.mjs`): runs on a machine with a USB radio and serves it on `AGENT_LISTEN` (one LAN address, default `127.0.0.1:4403`) to the IPs in `AGENT_ALLOW`. Install as a service with `scripts/write-agent-service.sh` (unit `mesh-radio-agent.service`, template `deploy/mesh-radio-agent.service.in`); logs: `journalctl -u mesh-radio-agent`.
- The agent and the bridge must be able to reach each other on the port (firewalls/VLANs). Test from the bridge host: `timeout 3 bash -c 'exec 3<>/dev/tcp/<agent-ip>/4403' && echo reachable` (the agent logs `refused <ip>` for clients not in its allowlist).

## Data and configuration

| Path | Contents |
|---|---|
| `bridge-server/bridge-config.json` | All settings saved from the dashboard. Contains passwords, tokens and the alert webhook URL: keep it private (`chmod 600`) |
| `bridge-server/data/nodes.json` | Node database (180-day retention) |
| `bridge-server/data/messages.json` | Message history (last 1000, 7 days) |

`BRIDGE_DATA_DIR` moves the data folder. To reset the node database or history, stop the
service, move the files away and start it again.

## Updating

```bash
cd /path/to/Mesh-Bridge
git pull origin Mesh-Bridge-Alpha-25.12.09
npm install                 # only needed when package.json changed
npm run build
sudo systemctl restart mesh-bridge
```

Before updating a deployment you care about, back up the folder (without `node_modules`) and
`bridge-config.json`. If you switched Node versions, run `npm rebuild` and
`sudo scripts/write-service.sh` before restarting.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `BRIDGE_PORT` | `8888` | HTTP + WebSocket port (falls back to the next free port in the list above) |
| `BRIDGE_TCP_RADIOS` | unset | Comma-separated `host:port` of networked radios (port 4403 = Meshtastic TCP API) |
| `BRIDGE_SERIAL_PORTS` | unset | Comma-separated serial ports the server may open; unset = every USB/ACM port not excluded |
| `AUTO_CONNECT` | `true` | `false` disables automatic radio connection |
| `BRIDGE_DATA_DIR` | `bridge-server/data` | Node database + message history folder |
| `HTTPS_PROXY` | unset | Proxy for outgoing web requests |
| `NODE_ENV` | `production` (in the unit) | Node environment |

Example:
```bash
BRIDGE_PORT=9080 AUTO_CONNECT=false node bridge-server/index.mjs
```

## Production checklist

- [ ] `npm run build` done for the current version
- [ ] Service installed with `sudo npm run service:install` (unit shows Node by absolute path)
- [ ] `BRIDGE_SERIAL_PORTS` set if other programs use serial devices on this machine
- [ ] Dashboard opens at `http://localhost:8888` and from another device
- [ ] Radio shows `configured: <name> (!<node id>)` in `journalctl -u mesh-bridge`
- [ ] `bridge-config.json` is private (`chmod 600`)
- [ ] Optional: phone alerts set up and "Send a test alert" works

## Troubleshooting

### Web UI shows a blank screen
Check `dist/` exists (`ls dist/`); rebuild with `npm run build`; restart.

### Can't connect from other devices
Check the firewall allows the port, the log shows the server listening on `0.0.0.0`, and both
devices are on the same network or VPN.

### WebSocket connection fails
Check the server log and the port. If you saved a custom bridge URL in the dashboard, clear it
(System & Logs → Bridge Server).

### Service won't start
```bash
sudo systemctl status mesh-bridge
sudo journalctl -u mesh-bridge -n 50
sudo ss -ltnp | grep :8888        # who holds the port
```
`NODE_MODULE_VERSION` errors: `node_modules` was built by another Node. Run `npm rebuild` with
the unit's Node, then `sudo scripts/write-service.sh`. After 5 failed starts in 10 minutes
systemd stops retrying: fix the cause, then `sudo systemctl reset-failed mesh-bridge && sudo systemctl start mesh-bridge`.

## Security

The dashboard is plain HTTP with **no login**: anyone who can reach the port can use it, send
messages and change settings. Keep it on a trusted LAN or behind a VPN. For internet access use
a reverse proxy (nginx, Caddy) with TLS and authentication. Restrict the port with firewall rules.

## Next steps

1. Connect your radios and check them under Devices
2. Configure bridging in Bridge Configuration
3. Set up integrations (AI, email, Discord, MQTT) and phone alerts
4. Watch Network Health and Topology
