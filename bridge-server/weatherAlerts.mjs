/**
 * Automatic NWS weather alerts: the bridge polls api.weather.gov for its configured area and
 * broadcasts new alerts to the mesh, without anyone typing #alerts.
 *
 * - Area: NWS zone/county codes (e.g. "XXZ000", "XXC000") or a point, from bridge-config.json
 *   ("weatherAlerts"). Nothing location-specific lives in the code.
 * - Filter: warnings + anything at or above a severity floor (default Severe); watches and
 *   advisories are opt-in.
 * - Dedupe by alert id (persisted in <dataDir>/weather-alerts.json, so a restart doesn't repeat
 *   anything); updates and cancellations of alerts we announced get a short follow-up.
 * - Messages stay under ~200 characters: short headline + end time.
 * - Rate limit: at most maxPerHour broadcasts, minSpacingSeconds apart, most severe first.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { join } from 'path';

export const DEFAULT_WEATHER_CONFIG = {
  enabled: false,
  zones: [],              // NWS forecast zone / county codes, e.g. ["XXZ000", "XXC000"]
  point: null,            // alternative to zones: { lat, lon }
  minSeverity: 'Severe',  // Extreme | Severe | Moderate | Minor
  includeWarnings: true,  // every "... Warning", whatever its severity
  includeWatches: false,
  includeAdvisories: false,
  announceUpdates: true,
  announceCancels: true,
  channel: 0,
  radioId: null,          // null = first connected radio
  pollMinutes: 2,
  maxPerHour: 6,
  minSpacingSeconds: 30,
  timeZone: null,         // e.g. "America/Chicago"; null = the server's time zone
};

const SEVERITY_RANK = { Unknown: 0, Minor: 1, Moderate: 2, Severe: 3, Extreme: 4 };
const MAX_CHARS = 200;
const LOG_SIZE = 50;
const NWS_URL = 'https://api.weather.gov/alerts/active';
const USER_AGENT = 'Mesh-Bridge weather alerts (https://github.com/IceNet-01/Mesh-Bridge)';

/** warning | watch | advisory | statement | other, from the NWS event name */
export function alertType(event = '') {
  if (/warning$/i.test(event)) return 'warning';
  if (/watch$/i.test(event)) return 'watch';
  if (/advisory$/i.test(event)) return 'advisory';
  if (/(statement|outlook|message)$/i.test(event)) return 'statement';
  return 'other';
}

/** Does this alert pass the configured filter? */
export function passesFilter(props, config) {
  if (props.status && props.status !== 'Actual') return false; // tests, exercises, drafts
  const rank = SEVERITY_RANK[props.severity] ?? 0;
  const floor = SEVERITY_RANK[config.minSeverity] ?? SEVERITY_RANK.Severe;
  switch (alertType(props.event)) {
    case 'warning': return config.includeWarnings || rank >= floor;
    case 'watch': return !!config.includeWatches;
    case 'advisory': return !!config.includeAdvisories || rank >= floor;
    default: return rank >= floor;
  }
}

function clean(text) {
  return String(text || '')
    .replace(/\.\.\./g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "Thu 6:00 PM" in the configured time zone */
export function shortTime(iso, timeZone) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  try {
    return d.toLocaleString('en-US', {
      weekday: 'short', hour: 'numeric', minute: '2-digit', ...(timeZone ? { timeZone } : {}),
    });
  } catch {
    return d.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  }
}

function fitTo(text, max = MAX_CHARS) {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
}

/** The mesh text for an alert. kind: new | update | cancel */
export function formatAlert(props, kind, timeZone) {
  const event = clean(props.event) || 'Weather alert';
  const until = shortTime(props.ends || props.expires, timeZone);
  if (kind === 'cancel') return fitTo(`✅ NWS: ${event} cancelled.`);
  const head = kind === 'update'
    ? `🔄 NWS: ${event} updated${until ? `, until ${until}` : ''}.`
    : `⚠️ NWS: ${event}${until ? ` until ${until}` : ''}.`;
  return fitTo(`${head} ${detailFor(props, event)}`.trim());
}

/**
 * The NWS headline when it is about this event (one product often carries several alerts that
 * share a headline), in normal case; otherwise the area, e.g. "For Judith Basin County".
 */
function detailFor(props, event) {
  let headline = clean(props.parameters?.NWSheadline?.[0] || '');
  if (headline && headline.toUpperCase().startsWith(event.toUpperCase())) {
    if (headline === headline.toUpperCase()) {
      headline = headline.toLowerCase().replace(/^\w/, c => c.toUpperCase())
        .replace(/\b(am|pm)\b/g, m => m.toUpperCase())
        .replace(/\b([a-z]{2,3}t)\b/g, m => (/^(cst|cdt|mst|mdt|est|edt|pst|pdt|akst|hst)$/.test(m) ? m.toUpperCase() : m));
    }
    // Drop the event name itself (already in the message)
    const rest = headline.slice(event.length).replace(/^[\s,:-]+/, '').replace(/^\w/, c => c.toUpperCase());
    // "In effect until 2 PM MST" only repeats the end time we already give: use the area then
    if (rest && !/^(remains |now )?in effect\b/i.test(rest)) return rest;
  }
  const area = clean(props.areaDesc || '');
  return area ? `For ${area}.` : '';
}

export class WeatherAlertService {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir      where weather-alerts.json is kept
   * @param {(text: string, channel: number, radioId: string|null) => Promise<string>} opts.send
   *        broadcasts one text; resolves with a status ("confirmed", ...) or throws
   * @param {(state: object) => void} [opts.onChange]  called when the log or status changes
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor({ dataDir, send, onChange = () => {}, fetchImpl = fetch }) {
    this.config = { ...DEFAULT_WEATHER_CONFIG };
    this.dataDir = dataDir;
    this.send = send;
    this.onChange = onChange;
    this.fetchImpl = fetchImpl;
    this.seen = {};        // alert id -> { event, expires, announced }
    this.log = [];         // newest first: { time, id, kind, event, text, status }
    this.queue = [];       // { id, kind, rank, text, expires }
    this.sentTimes = [];   // broadcast times within the last hour
    this.lastPoll = null;
    this.lastError = null;
    this.pollTimer = null;
    this.sendTimer = null;
    this.loadState();
  }

  get stateFile() { return join(this.dataDir, 'weather-alerts.json'); }

  loadState() {
    try {
      if (existsSync(this.stateFile)) {
        const s = JSON.parse(readFileSync(this.stateFile, 'utf8'));
        this.seen = s.seen || {};
        this.log = Array.isArray(s.log) ? s.log.slice(0, LOG_SIZE) : [];
      }
    } catch (error) {
      console.error(`⚠️  Could not read ${this.stateFile}: ${error.message}`);
    }
  }

  saveState() {
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ seen: this.seen, log: this.log }));
      renameSync(tmp, this.stateFile);
    } catch (error) {
      console.error(`⚠️  Could not save ${this.stateFile}: ${error.message}`);
    }
  }

  /** Apply settings (from bridge-config.json or the dashboard). Throws on invalid values. */
  update(partial = {}) {
    const next = { ...this.config };
    for (const key of ['enabled', 'includeWarnings', 'includeWatches', 'includeAdvisories', 'announceUpdates', 'announceCancels']) {
      if (typeof partial[key] === 'boolean') next[key] = partial[key];
    }
    if (partial.zones !== undefined) {
      const list = (Array.isArray(partial.zones) ? partial.zones : String(partial.zones).split(','))
        .map(z => String(z).trim().toUpperCase()).filter(Boolean);
      const bad = list.filter(z => !/^[A-Z]{2}[CZ]\d{3}$/.test(z));
      if (bad.length) throw new Error(`Not an NWS zone/county code: ${bad.join(', ')} (expected e.g. XXZ000 or XXC000)`);
      next.zones = list;
    }
    if (partial.point !== undefined) {
      if (partial.point === null || partial.point === '') next.point = null;
      else {
        const lat = Number(partial.point.lat), lon = Number(partial.point.lon);
        if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) throw new Error('Point needs a valid lat and lon');
        next.point = { lat, lon };
      }
    }
    if (partial.minSeverity !== undefined) {
      if (!(partial.minSeverity in SEVERITY_RANK) || partial.minSeverity === 'Unknown') throw new Error(`Unknown severity: ${partial.minSeverity}`);
      next.minSeverity = partial.minSeverity;
    }
    const num = (key, min, max) => {
      if (partial[key] === undefined) return;
      const v = Number(partial[key]);
      if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${key} must be between ${min} and ${max}`);
      next[key] = v;
    };
    num('channel', 0, 7);
    num('pollMinutes', 1, 60);
    num('maxPerHour', 1, 30);
    num('minSpacingSeconds', 5, 600);
    if (partial.radioId !== undefined) next.radioId = partial.radioId || null;
    if (partial.timeZone !== undefined) next.timeZone = partial.timeZone || null;
    this.config = next;
    this.restart();
    return this.config;
  }

  publicState() {
    return {
      config: this.config,
      log: this.log,
      lastPoll: this.lastPoll,
      lastError: this.lastError,
      queued: this.queue.length,
    };
  }

  restart() {
    this.stop();
    if (this.config.enabled && this.hasArea()) {
      this.pollTimer = setInterval(() => this.poll().catch(() => {}), this.config.pollMinutes * 60000);
      setTimeout(() => this.poll().catch(() => {}), 5000);
    }
  }

  stop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  hasArea() {
    return this.config.zones.length > 0 || !!this.config.point;
  }

  url() {
    if (this.config.zones.length) return `${NWS_URL}?zone=${this.config.zones.join(',')}`;
    if (this.config.point) return `${NWS_URL}?point=${this.config.point.lat.toFixed(4)},${this.config.point.lon.toFixed(4)}`;
    return null;
  }

  async fetchAlerts() {
    const url = this.url();
    if (!url) throw new Error('No area configured (zones or point)');
    const res = await this.fetchImpl(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/geo+json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`NWS answered HTTP ${res.status}`);
    const data = await res.json();
    return (data.features || []).map(f => f.properties || {}).filter(p => p.id);
  }

  /**
   * Decide what to announce for a list of alert property objects. Pure apart from reading
   * this.seen; returns [{ id, kind, rank, text, expires, event }].
   */
  plan(alerts) {
    const actions = [];
    for (const p of alerts) {
      if (this.seen[p.id]) continue;
      const refs = (p.references || []).map(r => r.identifier).filter(Boolean);
      const announcedRef = refs.some(id => this.seen[id]?.announced);
      let kind = null;
      if (p.messageType === 'Cancel') {
        if (announcedRef && this.config.announceCancels) kind = 'cancel';
      } else if (p.messageType === 'Update' && announcedRef) {
        if (this.config.announceUpdates) kind = 'update';
      } else if (passesFilter(p, this.config)) {
        kind = 'new';
      }
      actions.push({
        id: p.id,
        event: p.event,
        kind,                       // null = seen but not announced
        rank: SEVERITY_RANK[p.severity] ?? 0,
        expires: p.ends || p.expires || null,
        text: kind ? formatAlert(p, kind, this.config.timeZone) : null,
        announcedRef,
      });
    }
    return actions;
  }

  /**
   * Fetch and handle the current alerts. With dryRun nothing is sent or remembered: the result
   * says what would be announced now.
   */
  async poll({ dryRun = false } = {}) {
    try {
      const alerts = await this.fetchAlerts();
      const actions = this.plan(alerts);
      this.lastPoll = new Date().toISOString();
      this.lastError = null;
      if (dryRun) {
        return { active: alerts.length, wouldSend: actions.filter(a => a.kind).map(a => ({ kind: a.kind, text: a.text })) };
      }
      for (const a of actions) {
        // An update or cancel of an announced alert counts as announced (its own updates follow)
        this.seen[a.id] = { event: a.event, expires: a.expires, announced: !!a.kind || a.announcedRef };
        if (a.kind) this.queue.push(a);
      }
      this.queue.sort((x, y) => y.rank - x.rank);
      this.prune();
      this.saveState();
      this.pump();
      this.onChange(this.publicState());
      return { active: alerts.length, queued: actions.filter(a => a.kind).length };
    } catch (error) {
      this.lastError = error.message;
      this.lastPoll = new Date().toISOString();
      this.onChange(this.publicState());
      throw error;
    }
  }

  /** Forget alerts that ended more than a day ago */
  prune() {
    const cutoff = Date.now() - 24 * 3600e3;
    for (const [id, s] of Object.entries(this.seen)) {
      const end = s.expires ? new Date(s.expires).getTime() : 0;
      if (end && end < cutoff) delete this.seen[id];
    }
  }

  /** Send queued announcements, respecting spacing and the hourly limit */
  pump() {
    if (this.sendTimer) return;
    const next = () => {
      this.sendTimer = null;
      if (!this.queue.length) return;
      const now = Date.now();
      this.sentTimes = this.sentTimes.filter(t => now - t < 3600e3);
      if (this.sentTimes.length >= this.config.maxPerHour) {
        this.sendTimer = setTimeout(next, Math.max(5000, this.sentTimes[0] + 3600e3 - now));
        return;
      }
      const item = this.queue.shift();
      if (item.expires && new Date(item.expires).getTime() < now) {
        this.addLog(item, 'expired before it could be sent');
        this.sendTimer = setTimeout(next, 0);
        return;
      }
      this.sentTimes.push(now);
      let delay = this.config.minSpacingSeconds * 1000;
      Promise.resolve()
        .then(() => this.send(item.text, this.config.channel, this.config.radioId))
        .then(status => this.addLog(item, status || 'sent'))
        .catch(error => {
          if (error?.retry) {
            // No radio connected yet (e.g. just after a restart): keep it and try again shortly
            this.sentTimes.pop();
            this.queue.unshift(item);
            delay = 30000;
            return;
          }
          this.addLog(item, `not confirmed: ${error?.message || error}`);
        })
        .finally(() => {
          this.sendTimer = setTimeout(next, delay);
        });
    };
    this.sendTimer = setTimeout(next, 0);
  }

  addLog(item, status) {
    this.log.unshift({ time: new Date().toISOString(), id: item.id, kind: item.kind, event: item.event, text: item.text, status });
    this.log = this.log.slice(0, LOG_SIZE);
    this.saveState();
    this.onChange(this.publicState());
  }
}
