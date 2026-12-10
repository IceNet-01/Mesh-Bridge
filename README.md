# Mesh Bridge - Meshtastic Relay Station

A **web-based communication gateway** for Meshtastic radios: message bridging between 2+ radios, direct messages, an AI assistant, email/Discord/MQTT integrations, phone alerts, interactive `#commands`, a topology view and real-time monitoring. A Node.js bridge server talks to the radios with the official Meshtastic libraries and serves a React dashboard that works on a desktop and on a phone.

**Meshtastic-only** - focused on the Meshtastic protocol.

**Works great with just ONE radio!** Bridging needs two, but the AI assistant, commands, notifications, alerts and monitoring are useful with a single device.

![License](https://img.shields.io/badge/license-Dual%20(Non--Commercial%2FCommercial)-blue.svg)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows-lightgrey.svg)
![Version](https://img.shields.io/badge/version-Alpha%2025.12-orange.svg)
![Type](https://img.shields.io/badge/type-Web%20App-blue.svg)

## Screenshots

All screenshots use made-up demo data. Phone shots are 390 px wide (iPhone 14); desktop shots are 1440 px.

| Dashboard | Messages (direct messages and replies) |
|---|---|
| ![Dashboard](docs/screenshots/desktop-dashboard.png) | ![Messages](docs/screenshots/desktop-messages.png) |
| **Topology** | **Map** |
| ![Topology](docs/screenshots/desktop-topology.png) | ![Map](docs/screenshots/desktop-map.png) |
| **Node database** | **Network health** |
| ![Nodes](docs/screenshots/desktop-nodes.png) | ![Network Health](docs/screenshots/desktop-network-health.png) |
| **Phone alerts (webhook)** | **AI assistant (Ollama)** |
| ![Phone Alerts](docs/screenshots/desktop-alerts.png) | ![AI Settings](docs/screenshots/desktop-ai-settings.png) |
| **Emergency response** | **TAK tactical view** |
| ![Emergency Response](docs/screenshots/desktop-emergency.png) | ![Tactical View](docs/screenshots/desktop-tactical.png) |

### On a phone

| Home | Messages | Reply as a DM | Nodes | Topology | All views |
|---|---|---|---|---|---|
| <img src="docs/screenshots/phone-dashboard.png" width="140" alt="Phone dashboard"> | <img src="docs/screenshots/phone-messages.png" width="140" alt="Phone messages"> | <img src="docs/screenshots/phone-dm-reply.png" width="140" alt="Phone DM reply"> | <img src="docs/screenshots/phone-nodes.png" width="140" alt="Phone nodes"> | <img src="docs/screenshots/phone-topology.png" width="140" alt="Phone topology"> | <img src="docs/screenshots/phone-more.png" width="140" alt="Phone menu"> |

More in [docs/screenshots/](docs/screenshots/).

---

## What's new in Alpha 25.12

- 📱 **Phone layout** - below 1024 px the dashboard has a top bar, a bottom tab bar (Home, Messages, Nodes, Map, More), cards instead of tables, 44 px tap targets, iPhone safe areas, a message composer within thumb reach, and Add to Home Screen icons.
- 💾 **Server-side node database and message history** - the bridge keeps nodes and messages on disk and sends them to every dashboard that connects, so a phone or a new browser opens with the full picture.
- 💬 **Direct messages and replies** - send to one node or the whole channel, reply to a message as a DM, and message a node straight from the node list.
- 🔌 **Radio auto-connect on the server only** - dashboards no longer scan for or connect radios; `BRIDGE_SERIAL_PORTS` limits which ports the server may open.
- 🔔 **Phone alerts** - a DM to the bridge or a `#sos` call is POSTed to a webhook (Home Assistant, ntfy, Node-RED, …).
- ⚡ **Faster first load** - views load on demand; the first load dropped from 314 KB to 87 KB gzipped.
- 🕸️ **Topology view** - nodes by hop count, direct links coloured by SNR, and node-to-node links from Meshtastic Neighbor Info.
- 🛠️ **One systemd unit** - every installer writes the same `mesh-bridge.service`, with Node by absolute path and a check that Node can load the native modules.

Full list: [CHANGELOG.md](CHANGELOG.md).

## Features

🎯 **Core**
- 📡 **1+ Meshtastic radios** over USB serial (Bluetooth also supported)
- 🔄 **Automatic bidirectional forwarding** between radios (2+ radios) on channels with the same PSK
- 🛡️ Message deduplication and loop prevention
- 🔌 **Server-side auto-connect** of USB radios, optionally limited to an allowlist (`BRIDGE_SERIAL_PORTS`, stable `/dev/serial/by-id/` paths) plus a port exclusion list in the UI
- 🔄 Self-healing reconnection and stable radio IDs
- 🔋 Built for 24/7: bounded buffers (5000 console lines, 1000 messages), hourly dedup-cache cleanup, memory stats every 10 minutes
- 🚫 Optional "disable features on the default public channel" switch

💬 **Messaging**
- Live message monitor with search (text, sender, radio) and filters (All, DMs, Forwarded, Duplicates)
- **Send to the channel or to one node** (direct message, with delivery acknowledgement requested)
- **Reply** to any received message as a DM; **message a node** from the node list or topology view
- Message history kept by the server (last 1000 messages, 7 days) and shown to every dashboard

📊 **Monitoring**
- Dashboard with live statistics and message rate
- **Node database** kept by the server (180 days): names, hardware, battery, SNR, telemetry, position
- **Topology**: hops from the bridge, direct links by SNR, Neighbor Info links
- Interactive map, TAK-style tactical view, RF site planner
- Network health: channel utilisation, airtime, signal quality, environmental sensors

⚙️ **Radio configuration**
- Get/set all 8 channels over serial (name, PSK, role, uplink/downlink)
- LoRa, device, position, power, network, display and Bluetooth settings

🤖 **Commands from the mesh** - `#ping`, `#weather`, `#ai` and more (see [Command reference](#command-reference)), rate-limited to 10/min per user

🧠 **AI assistant** - `#ai` / `#ask` answered by a local [Ollama](https://ollama.com) model, shortened to fit a Meshtastic message, 3 queries/min per user, no cloud

📧 **Integrations** - email (SMTP), Discord webhook and two-way Discord bot, MQTT bridge, advertisement bot, NWS weather alerts

🔔 **Phone alerts** - one webhook URL for DMs to the bridge and SOS calls (JSON for Home Assistant and friends, or ntfy)

🚨 **Emergency response** - SOS keyword tracking with auto-response, status tracking, SOS waypoints

✉️ **Store-and-forward** - `#msg <name> <text>` (or the Mailbox view) holds a message for a node that is out of range and delivers it as an acknowledged direct message when the bridge next hears that node

🌩️ **Automatic NWS weather alerts** - the bridge itself watches the National Weather Service for your zones and broadcasts new warnings to the mesh (once each, with short updates and cancellations), no dashboard needed

🎨 **UI** - dark theme, real-time updates over WebSocket, works on desktop and phone, installable as a PWA (offline cache only over HTTPS)

---

## 🚀 Quick start

### Requirements

- **Node.js 20 or newer** (22 recommended; the installer sets up Node 22 with nvm)
- A modern browser (Chrome, Firefox, Edge, Safari, iOS Safari)
- 1+ Meshtastic radio on USB (2+ for bridging); the service user must be in the `dialout` group
- Optional: [Ollama](https://ollama.com) for `#ai`, an SMTP account, a Discord webhook/bot, an MQTT broker, Home Assistant or ntfy for phone alerts

### Development mode

```bash
git clone https://github.com/IceNet-01/Mesh-Bridge.git
cd Mesh-Bridge
npm install
npm run start
```

This starts two servers:
- **Bridge server** on port **8888** (HTTP + WebSocket)
- **Vite dev UI** on http://localhost:5173 (hot reload; it connects to the bridge on 8888)

### Run as a service (Linux, recommended)

```bash
# Full install: Node 22 via nvm if needed, npm install, build, systemd service
bash scripts/install.sh

# Or, after npm install && npm run build, just the service:
sudo ./install-service.sh            # same as: sudo npm run service:install
```

Both write one unit, `/etc/systemd/system/mesh-bridge.service`, from [`deploy/mesh-bridge.service.in`](deploy/mesh-bridge.service.in) via [`scripts/write-service.sh`](scripts/write-service.sh):
- runs the service user's Node **by absolute path** (never `npm run`, never "whatever node is on PATH")
- refuses to install if that Node can't load the native modules in `node_modules` (fix: `npm rebuild`)
- restarts on failure every 30 s and gives up after 5 failed starts in 10 minutes
- `BRIDGE_PORT` (default 8888) and an optional `BRIDGE_SERIAL_PORTS` allowlist

```bash
# Port and the radios the server may auto-connect (comma-separated by-id paths)
sudo BRIDGE_PORT=8888 BRIDGE_SERIAL_PORTS=/dev/serial/by-id/usb-...-if00 ./install-service.sh

# Show the unit without installing anything
scripts/write-service.sh --print

# Change the port or allowlist later
sudo scripts/write-service.sh --port 9080 --serial-ports /dev/serial/by-id/usb-...-if00
sudo systemctl restart mesh-bridge
```

**Service management:**
```bash
sudo systemctl status mesh-bridge
sudo systemctl restart mesh-bridge
sudo journalctl -u mesh-bridge -f
sudo bash scripts/uninstall.sh       # remove the service
```

After a (re)start the radio is connected within a few seconds (log: `configured: <name> (!<node id>)`).

More detail: [DEPLOYMENT.md](DEPLOYMENT.md).

### Manual production run

```bash
npm run build
npm run production                 # build + start, UI and WebSocket on port 8888
# or: BRIDGE_PORT=8888 node bridge-server/index.mjs
```

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `BRIDGE_PORT` | `8888` | HTTP + WebSocket port. If it is taken the server tries 9080, 7080, 8765, … |
| `BRIDGE_TCP_RADIOS` | (unset) | Comma-separated `host:port` of networked radios (Meshtastic TCP API, default port 4403): WiFi/Ethernet radios, meshtasticd, or the radio agent below. Also `tcpRadios` in `bridge-config.json` |
| `BRIDGE_SERIAL_PORTS` | (unset) | Comma-separated serial ports (ideally `/dev/serial/by-id/...`) the server may open. Unset: every USB/ACM port that isn't excluded in the UI |
| `AUTO_CONNECT` | `true` | `false` stops the server from auto-connecting radios (connect from Devices instead) |
| `BRIDGE_DATA_DIR` | `bridge-server/data` | Where the node database and message history are saved |
| `HTTPS_PROXY` | (unset) | Proxy for outgoing web requests (weather, updates) |

---

## Network access

The server listens on all interfaces (`0.0.0.0`), so any device on your network can open `http://<server-ip>:8888`. The startup log lists the LAN URLs.

- The dashboard is **plain HTTP with no login**. Keep it on a trusted network or reach it over a VPN (WireGuard works well for a phone). For internet exposure put a reverse proxy with TLS and authentication in front of it.
- **On a phone:** open the URL in Safari/Chrome and use *Add to Home Screen*. It opens full screen with its own icon and keeps the open view in the URL (`#/messages`). The offline cache (service worker) only works over HTTPS.
- The dashboard reconnects on its own when the phone wakes up or the network comes back.

---

## Configuration

Everything is set in the dashboard and saved by the server to `bridge-server/bridge-config.json` (created on first save; it holds passwords and tokens, so keep it private).

### AI assistant (`#ai` via Ollama)

1. Install Ollama on the bridge machine (Integrations → **Ollama Installer**, or from https://ollama.com) and pull a small model, e.g. `ollama pull llama3.2:1b` (~700 MB; fine on a Raspberry Pi 4/5 or a mini PC).
2. Integrations → **AI Assistant**: check that Ollama shows as running, pick the model, enable the assistant.
3. From a radio: `#ai what is the boiling point of water at 8000 ft?` Answers are shortened to fit one Meshtastic message (~200 characters). Limit: 3 questions per minute per user. The bridge talks to Ollama at `http://localhost:11434`.

How it behaves on small machines:
- **60-second timeout** per question (a cold model load on a small CPU alone can take ~15 s).
- The model is **kept loaded for 24 hours** between questions (`keep_alive`; Ollama's own default is 5 minutes) and **warmed up** when the bridge starts, when the assistant is enabled and when the model is changed, so the first question doesn't pay the load time.
- If Ollama isn't up yet when the bridge starts (e.g. right after a reboot), the assistant stays enabled: `#ai` answers once Ollama is running. A failed check no longer switches the assistant off in `bridge-config.json`.
- The model, endpoint, keep-alive and timeout chosen in the dashboard are saved in `bridge-config.json` (`aiModel`, `aiEndpoint`, `aiKeepAlive`, `aiTimeout`).

**Isolation (project policy).** `#ai` is text in, text out, and must stay that way:
- The bridge sends one prompt to Ollama's `/api/generate` (the question plus a little mesh context) and sends the answer back to the mesh as a text message. Nothing else.
- The model gets **no tools, no function calling, no command execution and no network actions**, and **nothing the model outputs is ever executed**, parsed as a command or used to change settings.
- Keep Ollama on the bridge machine itself (`http://localhost:11434`) or another trusted host.
- Any future change to the AI (bigger model, other machine, new prompt data) must keep this isolation. Giving the model tools or letting its output act on the system is out of scope for this project.

Separately from the AI, two dashboard features run commands on the bridge machine when someone clicks them: **System Update** (git pull, npm install, build) and the **Ollama Installer**. Anyone who can open the dashboard can use them (it has no login), so keep the dashboard on a trusted network.

### Two radios on two presets, and radios on other machines

One bridge can use several radios and forwards text between them on channels with the same
PSK (the LoRa preset doesn't matter). So a radio on LONG_MODERATE and one on LONG_FAST on the
same bridge join the two meshes, including the default channel unless "disable public channel"
is on.

The radios don't have to be plugged into the bridge's machine:

- **WiFi/Ethernet Meshtastic radios and meshtasticd** serve the Meshtastic TCP API on port 4403. Add them as `tcpRadios: ["192.168.1.50:4403"]` in `bridge-config.json` or `BRIDGE_TCP_RADIOS=192.168.1.50:4403`.
- **A USB radio on another machine**: run the **radio agent** there. It serves that radio's stream over TCP (same framing as port 4403), so the bridge connects to it like to a WiFi radio:

  ```bash
  # On the machine with the USB radio (needs this repo + npm install there)
  scripts/write-agent-service.sh --serial /dev/serial/by-id/usb-...-if00 \
      --listen <this machine's LAN IP>:4403 --allow <bridge IP> --print   # check
  sudo scripts/write-agent-service.sh --serial ... --listen ... --allow ...
  sudo systemctl enable --now mesh-radio-agent

  # On the bridge: BRIDGE_TCP_RADIOS=<agent machine IP>:4403 (or tcpRadios in bridge-config.json)
  ```

  The agent listens on one LAN address only (it refuses `0.0.0.0`), lets in only the IPs in `--allow`, and serves one client at a time. There is no other authentication: whoever can connect controls the radio, so list only the bridge.

The bridge reconnects networked radios automatically (every 30 s) after a network drop or an agent restart. TCP radios are not subject to `BRIDGE_SERIAL_PORTS` (they are configured explicitly), and only configured ones can be connected.

### Store-and-forward (`#msg` and the Mailbox)

The bridge holds messages for nodes that are out of range and delivers them the next time it hears
that node (any packet from it):

- **From a radio:** `#msg <shortname|!nodeid> <text>`, e.g. `#msg RDG Battery swap at noon`. The bridge answers `✉️ Queued for <name>` (or `delivering now` if the node was heard in the last 15 minutes) and, when it is delivered, DMs the sender `✉️ Delivered to <name>`.
- **From the dashboard:** Network → **Mailbox**: pick a node, type, *Hold*. The same view lists what is waiting and what was delivered, failed or expired, with a Cancel button.
- **Held DMs:** a direct message from the dashboard that the recipient didn't acknowledge is held here automatically (switch: *Hold dashboard DMs that fail*).
- **Delivery:** one direct message per held message (`✉️ From <sender>: <text>`), with `wantAck`, so the recipient's radio acknowledges it and ours retries. 15 s apart, one burst per heard node, at most one burst every 10 minutes per node; a failed delivery stops the burst and is retried later (up to 5 attempts).
- **Limits:** 10 waiting per node, 200 overall, kept 7 days; stored in `bridge-server/data/mailbox.json` (survives restarts). Settings: `bridge-config.json` → `mailbox`.

### Automatic weather alerts (NWS)

Emergency Response → **Weather Alerts** → *Automatic alerts (bridge server)*. The bridge polls
api.weather.gov every 2 minutes for your area and broadcasts new alerts to the mesh by itself:

- **Area**: NWS zone and/or county codes, e.g. `XXZ000, XXC000` (look yours up at https://alerts.weather.gov), or a point. Stored in `bridge-config.json` only.
- **Filter**: all warnings, plus anything at or above the severity floor (default *Severe*). Watches and advisories are opt-in.
- **Once per alert**: alert ids are remembered in `bridge-server/data/weather-alerts.json`, so a restart doesn't repeat anything. Updates and cancellations of an alert that was announced get a short follow-up (`🔄 … updated`, `✅ … cancelled`).
- **Short**: under 200 characters, e.g. `⚠️ NWS: Winter Storm Warning until Sat 9:00 PM. For <area>.`
- **Rate-limited**: at most 6 per hour, 30 s apart, most severe first; sent with `wantAck` so the radio retries until a neighbour rebroadcasts it.
- **Check now (no broadcast)** shows what would be sent right now; **Alerts sent** lists what went out.

The browser-side viewer below it no longer broadcasts anything (it used to, from every open dashboard, defaulting to California).

### Phone alerts (webhook)

Integrations → **Phone Alerts**. The bridge POSTs an alert when:
- someone sends one of the bridge's radios a **direct message** (bot commands like `#weather` are skipped), or
- **`#sos`** appears in any text, or an SOS waypoint arrives (checked before any filtering, so it is never swallowed).

At most one alert per sender and event every 15 seconds. "Send a test alert" checks the setup. The URL is kept on the bridge; the dashboard only shows its host.

**Home Assistant:**
1. Install the Home Assistant Companion app on the phone and sign in.
2. Create an automation with a **Webhook** trigger (keep "only accessible from the local network") and the action `notify.mobile_app_<your phone>` with title `{{ trigger.json.title }}` and message `{{ trigger.json.message }}`.
3. In Phone Alerts: URL `http://<home-assistant>:8123/api/webhook/<webhook id>`, format **JSON**, Save, Send a test alert.

**ntfy:** URL `http(s)://<ntfy server>/<topic>`, format **ntfy**, and subscribe to the topic in the ntfy app. SOS alerts are sent with priority *urgent*.

JSON body fields: `event` (`direct_message`, `sos`, `test`), `title`, `message`, `from`, `fromName`, `to`, `channel`, `text`, `radio`, `time` (plus `latitude`/`longitude` for SOS waypoints).

### Discord bot (two-way)

1. https://discord.com/developers/applications → New Application → Bot; enable **MESSAGE CONTENT INTENT**; copy the token.
2. OAuth2 → URL Generator → scope `bot`, permissions Send Messages, Read Message History, Add Reactions; invite the bot.
3. Discord Developer Mode → right-click the channel → Copy ID.
4. Integrations → **Email & Discord**: enable the bot, enter token and channel ID, save, restart the bridge.

### Discord webhook (one-way)

Discord: Server Settings → Integrations → Webhooks → copy the URL. Paste it in Integrations → Email & Discord, save, then use `#discord <message>` from a radio.

### Email

Integrations → Email & Discord: SMTP host, port, user, password (for Gmail use an app password), from/to. Test, save, then use `#email <message>`.

### MQTT

Integrations → MQTT: broker URL, credentials, topic prefix, QoS, retain. Test and save; messages are bridged automatically.

### Configuration file example

```json
{
  "aiEnabled": true,
  "email": { "enabled": false, "host": "smtp.example.com", "port": 587, "user": "…", "password": "…" },
  "discord": { "enabled": false, "webhook": "…", "botEnabled": false, "botToken": "…", "channelId": "…" },
  "mqtt": { "enabled": false, "brokerUrl": "mqtt://broker.example.com:1883", "topicPrefix": "meshtastic" },
  "weatherAlerts": { "enabled": true, "zones": ["XXZ000", "XXC000"], "minSeverity": "Severe",
                     "includeWatches": false, "channel": 0 },
  "alertWebhook": { "enabled": true, "url": "http://homeassistant.local:8123/api/webhook/…", "format": "json",
                    "onDirectMessage": true, "onSos": true, "includeText": true },
  "excludedPorts": ["/dev/serial/by-id/usb-...-if00"],
  "tcpRadios": ["192.168.1.50:4403"],
  "disablePublicChannel": true
}
```

The node database and message history are separate: `bridge-server/data/nodes.json` and `messages.json` (or `BRIDGE_DATA_DIR`).

---

## How it works

```
 Phone / desktop browser
   │  HTTP + WebSocket, port 8888 (plain HTTP, no login)
   ▼
 Bridge server (Node.js, bridge-server/index.mjs)
   ├─ serves the built dashboard (dist/)
   ├─ node database + message history  → bridge-server/data/
   ├─ commands, AI (Ollama), email, Discord, MQTT, phone alerts
   └─ auto-connects radios (BRIDGE_SERIAL_PORTS, excluded ports)
   │  USB serial (or Bluetooth)
   ▼
 Meshtastic radio(s)
```

In development the dashboard comes from Vite on port 5173 and connects to the bridge on 8888.

### Message flow

**With 2+ radios:** radio 1 receives a message → the bridge checks it isn't from one of its own radios (loop prevention) → finds the channel with the same PSK on radio 2 → forwards it → deduplication stops it coming back.

**With 1 radio:** commands, AI, notifications, alerts, Discord/MQTT and monitoring all work.

---

## Command reference

Send these from a radio; messages starting with `#` are commands.

| Command | Description | Example |
|---------|-------------|---------|
| `#ping` | Check the bridge is alive | `#ping` |
| `#help` | List commands | `#help` |
| `#status` | Bridge status | `#status` |
| `#time` | Current date and time | `#time` |
| `#uptime` | Bridge uptime | `#uptime` |
| `#version` | Software version | `#version` |
| `#weather [location]` | Weather report | `#weather Seattle` |
| `#forecast [location]` | Forecast | `#forecast Seattle` |
| `#alerts` / `#nws` | NWS weather alerts | `#alerts` |
| `#radios` | Connected radios | `#radios` |
| `#channels` | Configured channels | `#channels` |
| `#stats` | Message statistics | `#stats` |
| `#nodes` | Known nodes | `#nodes` |
| `#msg <name\|!id> <text>` | Hold a message until the node is heard (store-and-forward) | `#msg RDG Battery swap at noon` |
| `#ai [question]` / `#ask [question]` | Ask the AI assistant | `#ai What is Python?` |
| `#email [message]` | Send an email | `#email Sensor triggered` |
| `#discord [message]` | Post to Discord | `#discord Hello from the mesh` |
| `#notify [message]` | Email and Discord | `#notify Gate open` |

Rate limits: 10 commands per minute per user; 3 AI questions per minute per user. `#sos` is not a command: it triggers emergency handling and phone alerts.

---

## Known limitations

- **Replies are best effort.** Command replies and messages from the dashboard go out with `wantAck`: the radio retransmits up to 3 times until it hears a neighbour rebroadcast them, and the log says `✅ Command reply confirmed by the mesh` or `⚠️  Command reply not confirmed ... MAX_RETRANSMIT`. A confirmation means some node rebroadcast the message, not that the asker received it.
- Commands sent from the mesh in the first few seconds after a bridge restart (before the radio has connected) get no reply.
- The dashboard is plain HTTP with no login (by design, for a trusted LAN/VPN); the PWA offline cache needs HTTPS.
- Node-to-node links in Topology need the Meshtastic Neighbor Info module on those nodes (off by default).

## Troubleshooting

### Radios not connecting
1. `ls -l /dev/serial/by-id/` - is the radio there?
2. The service user needs the `dialout` group: `sudo usermod -a -G dialout $USER`, then log in again.
3. If `BRIDGE_SERIAL_PORTS` is set, only those ports are opened; check the path.
4. Only one program can hold a serial port: stop the Meshtastic CLI or other tools first.
5. `journalctl -u mesh-bridge -n 100 --no-pager` - a working radio logs `configured: <name> (!<node id>)`.

### Dashboard shows 0/1 radios right after a restart
Normal for a few seconds while the radio sends its configuration. If it stays at 0/1, see "Radios not connecting".

### A command reply didn't arrive
Look for the reply in `journalctl -u mesh-bridge`: `✅ Command reply confirmed by the mesh after N s` means a neighbour rebroadcast it; `⚠️  Command reply not confirmed ... MAX_RETRANSMIT` means no node rebroadcast it even after the radio's retries (out of range, or the channel was busy). Check SNR to the asking node (Topology, Nodes).

### "Cannot lock port"
Another program holds the port, or (before Alpha 25.12) a dashboard tried to open a radio the server already had. Set `BRIDGE_SERIAL_PORTS` and update; dashboards no longer connect radios.

### Service won't start / restarts
`systemctl status mesh-bridge` and `journalctl -u mesh-bridge -n 50`. A `NODE_MODULE_VERSION` error means `node_modules` was built for another Node: run `npm rebuild` with the unit's Node, then `sudo scripts/write-service.sh`. After 5 failed starts in 10 minutes systemd stops trying: fix the cause, then `sudo systemctl reset-failed mesh-bridge && sudo systemctl start mesh-bridge`.

### Phone alert test fails
The bridge must reach the webhook host and port (firewalls/VLANs). Home Assistant webhooks marked "local only" accept requests from private addresses only.

### Discord bot not working
Check the token, MESSAGE CONTENT INTENT, that the bot is in your server, and the channel ID; restart the bridge.

---

## Development

### Project structure

```
Mesh-Bridge/
├── bridge-server/
│   ├── index.mjs            # bridge server: radios, forwarding, commands, WebSocket API
│   ├── store.mjs            # node database + message history (saved to data/)
│   ├── alerts.mjs           # phone alert webhook
│   ├── protocols/           # Meshtastic serial + Bluetooth handlers
│   ├── data/                # created at runtime (gitignored)
│   └── bridge-config.json   # created at runtime (gitignored, holds secrets)
├── deploy/mesh-bridge.service.in   # systemd unit template
├── scripts/                 # install.sh, write-service.sh, uninstall*.sh, ...
├── src/renderer/            # React dashboard (components/, store/, lib/webSocketManager.ts)
├── docs/screenshots/        # README images (made-up data)
└── dist/                    # production build (npm run build)
```

### Scripts

```bash
npm run start        # bridge server + Vite dev UI
npm run bridge       # bridge server only
npm run dev          # Vite dev UI only
npm run build        # type check + production build into dist/
npm run production   # build, then serve on 8888
npx tsc --noEmit     # type check only
```

---

## Contributing

Contributions welcome: fork, create a feature branch, test (`npx tsc --noEmit`, `npm run build`), open a pull request against `Mesh-Bridge-Alpha-25.12.09`.

## License

Dual license: free for personal, educational and other non-commercial use; commercial use needs a commercial license. See [LICENSE](LICENSE).

## Credits

Built with [@meshtastic/core](https://www.npmjs.com/package/@meshtastic/core), [@meshtastic/transport-node-serial](https://www.npmjs.com/package/@meshtastic/transport-node-serial), [React](https://react.dev/), [TypeScript](https://www.typescriptlang.org/), [Vite](https://vite.dev/), [Tailwind CSS](https://tailwindcss.com/), [Zustand](https://github.com/pmndrs/zustand), [Leaflet](https://leafletjs.com/), [Recharts](https://recharts.org/), [Ollama](https://ollama.com/) and [discord.js](https://discord.js.org/).

## Support

- Issues: https://github.com/IceNet-01/Mesh-Bridge/issues
- Discussions: https://github.com/IceNet-01/Mesh-Bridge/discussions

**Happy meshing! 📡**
