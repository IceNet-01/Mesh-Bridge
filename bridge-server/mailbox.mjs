/**
 * Store-and-forward mailbox: the bridge holds messages for nodes that are out of range and
 * delivers them, as direct messages, the next time it hears that node.
 *
 * - From the mesh: "#msg <shortname|!nodeid> <text>". From the dashboard: the Mailbox view.
 *   Optionally, dashboard DMs that couldn't be delivered are held here too.
 * - Delivery: one DM per held message with wantAck (the recipient's radio acknowledges it; the
 *   sending radio retries up to 3 times), spaced out, one burst per heard node; a failed
 *   delivery stops the burst and is retried the next time the node is heard (after a cooldown),
 *   up to maxAttempts.
 * - The sender is told "queued" right away and, if they are a mesh node, "delivered" later.
 * - Kept in <dataDir>/mailbox.json (survives restarts); capped per recipient and overall;
 *   messages expire after ttlDays.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { join } from 'path';

export const DEFAULT_MAILBOX_CONFIG = {
  enabled: true,
  maxPerNode: 10,        // waiting messages per recipient
  maxTotal: 200,         // waiting messages overall
  ttlDays: 7,
  maxAttempts: 5,        // delivery attempts (each is a burst of the radio's own retries)
  retryMinutes: 10,      // cooldown between delivery bursts to the same node
  spacingSeconds: 15,    // between messages within a burst
  notifySender: true,    // DM the mesh sender when their message is delivered
  holdFailedDMs: true,   // hold dashboard DMs that couldn't be delivered
};

const KEEP_DONE_MS = 24 * 3600e3; // delivered/failed/expired entries stay visible for a day

export function nodeIdOf(num) {
  return '!' + (num >>> 0).toString(16).padStart(8, '0');
}

/**
 * Find the node a "#msg" target means. `nodes`: [{ num, nodeId, shortName, longName }].
 * Accepts "!a1b2c3d4", a short name (case-insensitive) or a long name (exact, then prefix).
 * Returns { node } or { error }.
 */
export function resolveTarget(nodes, query) {
  const q = String(query || '').trim();
  if (!q) return { error: 'No recipient given' };
  if (/^!?[0-9a-f]{8}$/i.test(q)) {
    const id = ('!' + q.replace(/^!/, '')).toLowerCase();
    const node = nodes.find(n => (n.nodeId || '').toLowerCase() === id);
    if (node) return { node };
    const num = parseInt(id.slice(1), 16);
    return { node: { num, nodeId: id, shortName: '????', longName: id } }; // unknown but valid id
  }
  const lower = q.toLowerCase();
  const byShort = nodes.filter(n => (n.shortName || '').toLowerCase() === lower);
  if (byShort.length === 1) return { node: byShort[0] };
  if (byShort.length > 1) return { error: `"${q}" matches ${byShort.length} nodes; use the !id` };
  const byLong = nodes.filter(n => (n.longName || '').toLowerCase() === lower);
  if (byLong.length === 1) return { node: byLong[0] };
  const byPrefix = nodes.filter(n => (n.longName || '').toLowerCase().startsWith(lower));
  if (byPrefix.length === 1) return { node: byPrefix[0] };
  if (byPrefix.length > 1) return { error: `"${q}" matches ${byPrefix.length} nodes; use the short name or !id` };
  return { error: `Unknown node "${q}"; use its short name or !id` };
}

function ago(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

export class Mailbox {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir
   * @param {(item: object, text: string) => Promise<void>} opts.deliver  sends one DM; throws on failure
   * @param {(toNum: number, text: string) => Promise<void>} [opts.notify] DM to a mesh sender
   * @param {(state: object) => void} [opts.onChange]
   */
  constructor({ dataDir, deliver, notify = async () => {}, onChange = () => {} }) {
    this.config = { ...DEFAULT_MAILBOX_CONFIG };
    this.dataDir = dataDir;
    this.deliver = deliver;
    this.notify = notify;
    this.onChange = onChange;
    this.items = [];             // all entries, oldest first
    this.lastBurst = new Map();  // node num -> time of the last delivery burst
    this.busy = new Set();       // node nums with a burst in progress
    this.load();
  }

  get file() { return join(this.dataDir, 'mailbox.json'); }

  load() {
    try {
      if (existsSync(this.file)) {
        const data = JSON.parse(readFileSync(this.file, 'utf8'));
        this.items = Array.isArray(data.items) ? data.items : [];
        // A burst interrupted by a restart: back to waiting
        for (const it of this.items) if (it.status === 'delivering') it.status = 'waiting';
      }
    } catch (error) {
      console.error(`⚠️  Could not read ${this.file}: ${error.message}`);
    }
  }

  save() {
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ items: this.items }));
      renameSync(tmp, this.file);
    } catch (error) {
      console.error(`⚠️  Could not save ${this.file}: ${error.message}`);
    }
    this.onChange(this.state());
  }

  update(partial = {}) {
    const next = { ...this.config };
    for (const key of ['enabled', 'notifySender', 'holdFailedDMs']) {
      if (typeof partial[key] === 'boolean') next[key] = partial[key];
    }
    const num = (key, min, max) => {
      if (partial[key] === undefined) return;
      const v = Number(partial[key]);
      if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${key} must be between ${min} and ${max}`);
      next[key] = v;
    };
    num('maxPerNode', 1, 50);
    num('maxTotal', 1, 1000);
    num('ttlDays', 1, 30);
    num('maxAttempts', 1, 20);
    num('retryMinutes', 1, 1440);
    num('spacingSeconds', 5, 300);
    this.config = next;
    return next;
  }

  state() {
    return { config: this.config, items: this.items.slice().reverse() };
  }

  waitingFor(num) {
    return this.items.filter(it => it.to === num && it.status === 'waiting');
  }

  /**
   * Hold a message. `to`: node num; `toName`; `from`: node num or 'dashboard'; `fromName`;
   * `text`; `source`: 'mesh' | 'dashboard' | 'held-dm'. Returns the entry; throws when full.
   */
  add({ to, toName, from, fromName, text, source = 'mesh' }) {
    if (!this.config.enabled) throw new Error('The mailbox is switched off');
    if (typeof to !== 'number' || to <= 0 || to === 0xffffffff) throw new Error('Invalid recipient');
    const body = String(text || '').trim();
    if (!body) throw new Error('Empty message');
    this.prune();
    if (this.waitingFor(to).length >= this.config.maxPerNode) {
      throw new Error(`${toName || nodeIdOf(to)} already has ${this.config.maxPerNode} messages waiting`);
    }
    if (this.items.filter(it => it.status === 'waiting').length >= this.config.maxTotal) {
      throw new Error('The mailbox is full');
    }
    const now = Date.now();
    const item = {
      id: `mb-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      to,
      toId: nodeIdOf(to),
      toName: toName || nodeIdOf(to),
      from,
      fromName: fromName || (typeof from === 'number' ? nodeIdOf(from) : 'Dashboard'),
      text: body,
      source,
      created: new Date(now).toISOString(),
      expires: new Date(now + this.config.ttlDays * 86400e3).toISOString(),
      attempts: 0,
      status: 'waiting',          // waiting | delivering | delivered | failed | expired | cancelled
      lastError: null,
      deliveredAt: null,
    };
    this.items.push(item);
    this.save();
    return item;
  }

  cancel(id) {
    const it = this.items.find(x => x.id === id);
    if (!it || (it.status !== 'waiting')) return false;
    it.status = 'cancelled';
    it.finishedAt = new Date().toISOString();
    this.save();
    return true;
  }

  /** Expire old waiting entries; forget finished ones after a day. */
  prune() {
    const now = Date.now();
    let changed = false;
    for (const it of this.items) {
      if (it.status === 'waiting' && new Date(it.expires).getTime() < now) {
        it.status = 'expired';
        it.finishedAt = new Date(now).toISOString();
        changed = true;
      }
    }
    const before = this.items.length;
    this.items = this.items.filter(it =>
      ['waiting', 'delivering'].includes(it.status) ||
      now - new Date(it.finishedAt || it.deliveredAt || it.created).getTime() < KEEP_DONE_MS);
    if (changed || this.items.length !== before) this.save();
  }

  /** The text the recipient gets */
  deliveryText(item) {
    const age = Date.now() - new Date(item.created).getTime();
    const when = age > 10 * 60000 ? ` (${ago(age)} ago)` : '';
    return `✉️ From ${item.fromName}${when}: ${item.text}`;
  }

  /**
   * A packet from `num` was heard: deliver what is waiting for it, unless a burst for this node
   * ran within retryMinutes. Returns the burst promise (or null).
   */
  onHeard(num) {
    if (!this.config.enabled || this.busy.has(num)) return null;
    if (!this.waitingFor(num).length) return null;
    const last = this.lastBurst.get(num) || 0;
    if (Date.now() - last < this.config.retryMinutes * 60000) return null;
    return this.burst(num);
  }

  async burst(num) {
    this.busy.add(num);
    this.lastBurst.set(num, Date.now());
    try {
      this.prune();
      const queue = this.waitingFor(num);
      for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        if (item.status !== 'waiting') continue; // cancelled meanwhile
        if (i > 0) await new Promise(r => setTimeout(r, this.config.spacingSeconds * 1000));
        item.status = 'delivering';
        item.attempts += 1;
        this.save();
        try {
          await this.deliver(item, this.deliveryText(item));
          item.status = 'delivered';
          item.deliveredAt = new Date().toISOString();
          item.lastError = null;
          this.save();
          if (this.config.notifySender && typeof item.from === 'number') {
            this.notify(item.from, `✉️ Delivered to ${item.toName}: "${item.text.slice(0, 40)}${item.text.length > 40 ? '…' : ''}"`)
              .catch(() => {});
          }
        } catch (error) {
          item.lastError = error?.message || String(error);
          item.status = item.attempts >= this.config.maxAttempts ? 'failed' : 'waiting';
          if (item.status === 'failed') item.finishedAt = new Date().toISOString();
          this.save();
          break; // the node is probably out of reach again: stop this burst, retry when heard
        }
      }
    } finally {
      this.busy.delete(num);
    }
  }
}
