/**
 * TCP transport for @meshtastic/core: talks to a Meshtastic radio over TCP using the stream API
 * framing (0x94 0xC3 + 16-bit length + protobuf). That is what a WiFi/Ethernet Meshtastic radio
 * and meshtasticd serve on port 4403, and what the Mesh Bridge radio agent
 * (agent/radio-agent.mjs) serves for a USB radio on another machine.
 *
 * Interface as @meshtastic/core expects of a transport: `toDevice` (WritableStream of
 * Uint8Array), `fromDevice` (ReadableStream of device output, incl. status events) and
 * `disconnect()`. Framing is done by the library's own Utils.toDeviceStream / fromDeviceStream.
 */

import net from 'node:net';
import { Readable, Writable } from 'node:stream';
import { Types, Utils } from '@meshtastic/core';

const { DeviceStatusEnum } = Types;

/** "tcp://host:port" or "host:port" -> { host, port } (port defaults to 4403) */
export function parseTcpAddress(address) {
  const s = String(address).replace(/^tcp:\/\//i, '').trim();
  const m = s.match(/^\[?([^\]\s]+?)\]?(?::(\d{1,5}))?$/);
  if (!m) throw new Error(`Not a host:port address: ${address}`);
  const port = m[2] ? parseInt(m[2], 10) : 4403;
  if (!(port > 0 && port < 65536)) throw new Error(`Invalid port in ${address}`);
  return { host: m[1], port };
}

export class TransportTcp {
  /**
   * Connect and resolve with a ready transport.
   * @param {string} host
   * @param {number} [port=4403]
   * @param {number} [timeoutMs=10000]
   */
  static create(host, port = 4403, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const fail = (error) => {
        socket.destroy();
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error(`TCP connect to ${host}:${port} timed out`)), timeoutMs);
      socket.once('error', (error) => {
        clearTimeout(timer);
        fail(error);
      });
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeAllListeners('error');
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 30000);
        resolve(new TransportTcp(socket));
      });
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.status = null;
    this.byUser = false;
    this.statusController = null;

    socket.on('error', (error) => {
      console.error(`[TCP] Connection error: ${error.message}`);
      this.setStatus(DeviceStatusEnum.DeviceDisconnected, 'socket-error');
    });
    socket.on('close', () => {
      if (!this.byUser) this.setStatus(DeviceStatusEnum.DeviceDisconnected, 'socket-closed');
    });

    // Device -> bridge: raw bytes -> decoded frames, plus our status events
    const frames = Readable.toWeb(socket).pipeThrough(Utils.fromDeviceStream());
    this._fromDevice = new ReadableStream({
      start: async (controller) => {
        this.statusController = controller;
        this.setStatus(DeviceStatusEnum.DeviceConnecting);
        this.setStatus(DeviceStatusEnum.DeviceConnected);
        const reader = frames.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          // The far end closed the connection: report it while the stream is still open (a status
          // queued after close() would be lost, and the bridge would never reconnect)
          if (!this.byUser) this.setStatus(DeviceStatusEnum.DeviceDisconnected, 'socket-closed');
          controller.close();
        } catch (error) {
          if (this.byUser) {
            controller.close();
          } else {
            this.setStatus(DeviceStatusEnum.DeviceDisconnected, 'read-error');
            controller.error(error instanceof Error ? error : new Error(String(error)));
          }
        } finally {
          reader.releaseLock();
        }
      },
    });

    // Bridge -> device: protobuf -> framed bytes -> socket
    this.abort = new AbortController();
    const encoder = Utils.toDeviceStream();
    this._toDevice = encoder.writable;
    this.pipe = encoder.readable.pipeTo(Writable.toWeb(socket), { signal: this.abort.signal }).catch((error) => {
      if (this.abort.signal.aborted || this.byUser) return;
      console.error(`[TCP] Write error: ${error?.message || error}`);
      this.setStatus(DeviceStatusEnum.DeviceDisconnected, 'write-error');
      socket.destroy();
    });
  }

  get toDevice() { return this._toDevice; }
  get fromDevice() { return this._fromDevice; }

  async disconnect() {
    this.byUser = true;
    this.setStatus(DeviceStatusEnum.DeviceDisconnected, 'user');
    this.abort.abort();
    await this.pipe?.catch(() => {});
    this.socket.destroy();
  }

  setStatus(status, reason) {
    if (status === this.status) return;
    this.status = status;
    try {
      this.statusController?.enqueue({ type: 'status', data: { status, reason } });
    } catch {
      // stream already closed
    }
  }
}
