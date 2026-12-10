# Screenshots

Images used by the main [README](../../README.md). All of them show **made-up demo data**: demo
nodes, messages and positions served by a test bridge with no real radio attached. No real node
names, locations or settings appear in them.

| File | View |
|---|---|
| `desktop-dashboard.png` | Dashboard (1440 px) |
| `desktop-messages.png` | Message monitor with direct messages and Reply |
| `desktop-nodes.png` | Node database |
| `desktop-topology.png` | Topology, one node selected |
| `desktop-map.png` | Map |
| `desktop-network-health.png` | Network health |
| `desktop-alerts.png` | Integrations → Phone Alerts |
| `desktop-ai-settings.png` | Integrations → AI Assistant (Ollama) |
| `desktop-emergency.png` | Emergency response |
| `desktop-tactical.png` | TAK tactical view |
| `desktop-devices.png` | Devices |
| `phone-dashboard.png` | Phone (390 px): Home |
| `phone-messages.png` | Phone: Messages |
| `phone-dm-reply.png` | Phone: after tapping Reply (direct message composer) |
| `phone-nodes.png` | Phone: Nodes |
| `phone-topology.png` | Phone: Topology |
| `phone-map.png` | Phone: Map |
| `phone-more.png` | Phone: the "More" menu with every view |
| `phone-alerts.png` | Phone: Phone Alerts settings |

## Retaking them

1. Run a bridge with demo data and no radio access, e.g.
   `AUTO_CONNECT=false BRIDGE_SERIAL_PORTS=/dev/serial/by-id/none BRIDGE_DATA_DIR=/tmp/demo-data BRIDGE_PORT=8098 node bridge-server/index.mjs`
   with made-up `nodes.json` / `messages.json` in `/tmp/demo-data`.
2. Take the shots with a browser at 390 × 844 (device scale 2, touch) for phone and 1440 × 900 for desktop.
3. Keep names, positions and settings made up; never use a real mesh.
