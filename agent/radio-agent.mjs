#!/usr/bin/env node
/**
 * Mesh Bridge radio agent: serve a USB Meshtastic radio over TCP, so a bridge on another
 * machine can use it (e.g. a second radio on a different LoRa preset).
 *
 * The Meshtastic serial stream and the Meshtastic TCP API (port 4403) use the same framing
 * (0x94 0xC3 + length + protobuf), so the agent just relays bytes between the serial port and
 * one TCP client. A bridge connects to it exactly like to a WiFi radio or meshtasticd:
 * tcpRadios: ["<agent host>:4403"] in bridge-config.json, or BRIDGE_TCP_RADIOS.
 *
 * Settings (environment):
 *   AGENT_SERIAL   serial device, ideally /dev/serial/by-id/...           (required)
 *   AGENT_LISTEN   address:port to listen on, default 127.0.0.1:4403. Use the machine's LAN
 *                  address (not 0.0.0.0) to serve the LAN.
 *   AGENT_ALLOW    comma-separated client IPs allowed to connect (required unless listening on
 *                  127.0.0.1 only). Everyone else is disconnected at once.
 *   AGENT_BAUD     default 115200
 *
 * One client at a time: a new allowed client replaces the old one (a bridge reconnecting after
 * a network drop must not be locked out by its own dead connection).
 *
 * Security: no authentication and no encryption beyond the IP allowlist; whoever connects can
 * control the radio. Keep it on a trusted network and list only the bridge's IP.
 */

import net from 'node:net';
import { SerialPort } from 'serialport';

const SERIAL = process.env.AGENT_SERIAL;
const LISTEN = process.env.AGENT_LISTEN || '127.0.0.1:4403';
const BAUD = parseInt(process.env.AGENT_BAUD || '115200', 10);
const ALLOW = (process.env.AGENT_ALLOW || '').split(',').map(s => s.trim()).filter(Boolean);

const log = (...args) => console.log(new Date().toISOString(), ...args);

const m = LISTEN.match(/^\[?([^\]]+?)\]?:(\d+)$/);
if (!SERIAL || !m) {
  console.error('Usage: AGENT_SERIAL=/dev/serial/by-id/... AGENT_LISTEN=<lan-ip>:4403 AGENT_ALLOW=<bridge-ip> node agent/radio-agent.mjs');
  process.exit(2);
}
const [, host, portText] = m;
const port = parseInt(portText, 10);
const localOnly = host === '127.0.0.1' || host === '::1' || host === 'localhost';
if (host === '0.0.0.0' || host === '::') {
  console.error('Refusing to listen on all interfaces: set AGENT_LISTEN to one LAN address, e.g. 192.168.1.10:4403');
  process.exit(2);
}
if (!localOnly && ALLOW.length === 0) {
  console.error('AGENT_ALLOW is required when listening on a network address (list the bridge\'s IP)');
  process.exit(2);
}
const allowed = (ip) => {
  const plain = String(ip || '').replace(/^::ffff:/, '');
  if (ALLOW.length === 0) return plain === '127.0.0.1' || plain === '::1';
  return ALLOW.includes(plain);
};

let serial = null;
let client = null;
let bytesUp = 0;
let bytesDown = 0;

function openSerial() {
  serial = new SerialPort({ path: SERIAL, baudRate: BAUD, autoOpen: false });
  serial.on('data', (chunk) => {
    bytesDown += chunk.length;
    if (client && !client.destroyed) client.write(chunk);
  });
  serial.on('error', (error) => log(`serial error: ${error.message}`));
  serial.on('close', () => {
    log('serial port closed; reopening in 5 s');
    if (client) client.destroy(); // the client's radio session is gone; it will reconnect
    setTimeout(openSerial, 5000);
  });
  serial.open((error) => {
    if (error) {
      log(`cannot open ${SERIAL}: ${error.message}; retrying in 5 s`);
      setTimeout(openSerial, 5000);
      return;
    }
    log(`serial open: ${SERIAL} @ ${BAUD}`);
  });
}

const server = net.createServer((socket) => {
  const who = `${socket.remoteAddress}:${socket.remotePort}`;
  if (!allowed(socket.remoteAddress)) {
    log(`refused ${who} (not in AGENT_ALLOW)`);
    socket.destroy();
    return;
  }
  if (client) {
    log(`new client ${who} replaces ${client.remoteAddress}:${client.remotePort}`);
    client.destroy();
  } else {
    log(`client connected: ${who}`);
  }
  client = socket;
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30000);
  socket.on('data', (chunk) => {
    bytesUp += chunk.length;
    if (serial?.isOpen) serial.write(chunk);
  });
  socket.on('error', (error) => log(`client ${who} error: ${error.message}`));
  socket.on('close', () => {
    if (client === socket) client = null;
    log(`client disconnected: ${who}`);
  });
});

server.on('error', (error) => {
  log(`listen error: ${error.message}`);
  process.exit(1);
});

openSerial();
server.listen(port, host, () => {
  log(`radio agent listening on ${host}:${port}; allowed: ${ALLOW.length ? ALLOW.join(', ') : 'localhost only'}`);
});

setInterval(() => {
  if (bytesUp || bytesDown) log(`traffic last 10 min: ${bytesDown} bytes from radio, ${bytesUp} bytes to radio`);
  bytesUp = 0;
  bytesDown = 0;
}, 600000).unref();

const stop = () => {
  log('stopping');
  client?.destroy();
  server.close();
  serial?.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
