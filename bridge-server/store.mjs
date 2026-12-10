/**
 * MeshStore - the bridge server's own node database and message history.
 *
 * The dashboard used to keep nodes and messages only in each browser's localStorage, so a
 * phone (or any new browser) started with an empty node list. The server now keeps them,
 * saves them to disk, and sends them to every client that connects.
 *
 * Files (JSON, written atomically, at most every few seconds):
 *   <dataDir>/nodes.json     - nodes heard, merged across radios (default retention 180 days)
 *   <dataDir>/messages.json  - recent text messages (default: last 1000, at most 7 days old)
 *
 * dataDir defaults to bridge-server/data (gitignored); override with BRIDGE_DATA_DIR.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { join } from 'path';

const DAY_MS = 24 * 60 * 60 * 1000;

// Fields that only replace the stored value when the update actually carries a value
const VALUE_FIELDS = [
  'snr', 'batteryLevel', 'voltage', 'channelUtilization', 'airUtilTx', 'uptimeSeconds',
  'temperature', 'humidity', 'pressure', 'gasResistance', 'iaq', 'hopsAway'
];

function isRealName(name, placeholder) {
  return typeof name === 'string' && name.length > 0 && name !== placeholder;
}

function toIso(value) {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? undefined : d.toISOString();
}

export class MeshStore {
  constructor({
    dataDir,
    maxMessages = 1000,
    nodeRetentionDays = 180,
    messageRetentionDays = 7,
    saveDelayMs = 5000,
  }) {
    this.dataDir = dataDir;
    this.maxMessages = maxMessages;
    this.nodeRetentionMs = nodeRetentionDays * DAY_MS;
    this.messageRetentionMs = messageRetentionDays * DAY_MS;
    this.saveDelayMs = saveDelayMs;

    this.nodes = new Map();   // nodeId ("!a1b2c3d4") -> node (JSON-ready: dates as ISO strings)
    this.messages = [];       // oldest first; the server pushes/shifts this same array
    this.saveTimer = null;
  }

  get nodesFile() { return join(this.dataDir, 'nodes.json'); }
  get messagesFile() { return join(this.dataDir, 'messages.json'); }

  /** Load both files. A missing or broken file just starts empty. */
  load() {
    try {
      if (existsSync(this.nodesFile)) {
        const list = JSON.parse(readFileSync(this.nodesFile, 'utf8'));
        for (const node of Array.isArray(list) ? list : []) {
          if (node && node.nodeId) this.nodes.set(node.nodeId, node);
        }
      }
    } catch (error) {
      console.error(`⚠️  Could not read ${this.nodesFile}: ${error.message} (starting with no nodes)`);
    }

    try {
      if (existsSync(this.messagesFile)) {
        const list = JSON.parse(readFileSync(this.messagesFile, 'utf8'));
        for (const msg of Array.isArray(list) ? list : []) {
          // The rest of the server expects Date objects
          if (msg && msg.id) this.messages.push({ ...msg, timestamp: new Date(msg.timestamp || Date.now()) });
        }
      }
    } catch (error) {
      console.error(`⚠️  Could not read ${this.messagesFile}: ${error.message} (starting with no history)`);
    }

    this.prune();
    console.log(`💾 Mesh store: ${this.nodes.size} node(s), ${this.messages.length} message(s) from ${this.dataDir}`);
  }

  /**
   * Merge a node update from a radio into the store and return the stored node.
   * Real names are never overwritten by placeholders ("Unknown", "????"), and a known
   * position or reading is kept when an update doesn't carry one.
   */
  upsertNode(update, radioId) {
    if (!update || !update.nodeId) return null;

    // Same node under another id format (matched by its number)?
    let existing = this.nodes.get(update.nodeId);
    if (!existing && typeof update.num === 'number') {
      for (const [key, node] of this.nodes) {
        if (node.num === update.num) {
          existing = node;
          this.nodes.delete(key);
          break;
        }
      }
    }

    const node = { ...(existing || {}) };
    node.nodeId = update.nodeId;
    if (typeof update.num === 'number') node.num = update.num;

    if (isRealName(update.longName, 'Unknown') || !node.longName) node.longName = update.longName || node.longName || 'Unknown';
    if (isRealName(update.shortName, '????') || !node.shortName) node.shortName = update.shortName || node.shortName || '????';
    if (isRealName(update.hwModel, 'Unknown') || !node.hwModel) node.hwModel = update.hwModel || node.hwModel || 'Unknown';

    for (const field of VALUE_FIELDS) {
      if (update[field] !== undefined && update[field] !== null) node[field] = update[field];
    }

    if (update.position && (update.position.latitude || update.position.longitude)) {
      node.position = {
        latitude: update.position.latitude,
        longitude: update.position.longitude,
        altitude: update.position.altitude,
        time: toIso(update.position.time),
      };
    }

    node.lastHeard = toIso(update.lastHeard) || new Date().toISOString();
    if (radioId) node.fromRadio = radioId;

    this.nodes.set(node.nodeId, node);
    this.scheduleSave();
    return node;
  }

  /**
   * Record a node's Neighbor Info report: the nodes it hears directly, with SNR.
   * `neighbors`: [{ num, snr }]. Returns the stored node.
   */
  setNeighbors(num, neighbors, radioId) {
    if (typeof num !== 'number') return null;
    const nodeId = '!' + num.toString(16).padStart(8, '0');
    const existing = this.nodes.get(nodeId);
    const node = existing ? { ...existing } : { nodeId, num, longName: 'Unknown', shortName: '????', hwModel: 'Unknown' };
    node.neighbors = (neighbors || [])
      .filter(n => typeof n.num === 'number')
      .map(n => ({ nodeId: '!' + n.num.toString(16).padStart(8, '0'), snr: n.snr }));
    node.neighborsUpdated = new Date().toISOString();
    if (!existing) node.lastHeard = node.neighborsUpdated;
    if (radioId && !node.fromRadio) node.fromRadio = radioId;
    this.nodes.set(nodeId, node);
    this.scheduleSave();
    return node;
  }

  getNode(nodeId) {
    return this.nodes.get(nodeId) || null;
  }

  getNodes() {
    return Array.from(this.nodes.values());
  }

  /** Drop nodes and messages past their retention. */
  prune() {
    const now = Date.now();
    for (const [key, node] of this.nodes) {
      const heard = new Date(node.lastHeard || 0).getTime();
      if (now - heard > this.nodeRetentionMs) this.nodes.delete(key);
    }
    const keep = this.messages.filter(m => now - new Date(m.timestamp).getTime() <= this.messageRetentionMs);
    const trimmed = keep.slice(-this.maxMessages);
    // Mutate in place: the server holds a reference to this array
    this.messages.splice(0, this.messages.length, ...trimmed);
  }

  /** Save a few seconds from now (many updates arrive in bursts). */
  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, this.saveDelayMs);
    // Don't keep the process alive just for a pending save
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  /** Write both files now (write to a temp file, then rename, so a crash can't leave half a file). */
  saveNow() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      mkdirSync(this.dataDir, { recursive: true });
      this.writeAtomic(this.nodesFile, this.getNodes());
      this.writeAtomic(this.messagesFile, this.messages.slice(-this.maxMessages));
    } catch (error) {
      console.error(`⚠️  Could not save the mesh store to ${this.dataDir}: ${error.message}`);
    }
  }

  writeAtomic(file, data) {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, file);
  }
}
