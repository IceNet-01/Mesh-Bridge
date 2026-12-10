/**
 * Alert webhook: tell a phone about direct messages to the bridge and SOS calls.
 *
 * The bridge POSTs to one configurable URL:
 *   - format "json": a JSON body (Home Assistant webhook trigger, Node-RED, n8n, ...)
 *   - format "ntfy": an ntfy topic URL (message as the body, Title/Priority/Tags headers)
 *
 * Settings live in bridge-config.json under "alertWebhook". The URL is treated as a secret
 * (a Home Assistant webhook id or an ntfy topic works like a password): it is never sent back
 * to dashboards in full, only its scheme and host.
 */

export const DEFAULT_ALERT_CONFIG = {
  enabled: false,
  url: '',
  format: 'json',          // 'json' | 'ntfy'
  onDirectMessage: true,   // a text addressed to one of the bridge's radios
  onSos: true,             // "#sos" in a text, or an SOS waypoint
  includeText: true,       // put the message text in the alert
};

const COOLDOWN_MS = 15000; // at most one alert per event type and sender every 15 s

function urlHint(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return '';
  }
}

export class AlertWebhook {
  constructor(config = {}) {
    this.config = { ...DEFAULT_ALERT_CONFIG };
    this.lastSent = new Map();
    this.update(config);
  }

  /** Settings as sent to dashboards: the URL is replaced by a hint. */
  publicConfig() {
    const { url, ...rest } = this.config;
    return { ...rest, urlSet: !!url, urlHint: urlHint(url) };
  }

  /**
   * Apply settings. `url` is only changed when a non-empty value is given (an empty field in
   * the dashboard means "keep the saved one"); `clearUrl: true` removes it.
   * Throws on an invalid URL or format.
   */
  update(partial = {}) {
    const next = { ...this.config };
    for (const key of ['enabled', 'onDirectMessage', 'onSos', 'includeText']) {
      if (typeof partial[key] === 'boolean') next[key] = partial[key];
    }
    if (partial.format !== undefined) {
      if (!['json', 'ntfy'].includes(partial.format)) throw new Error(`Unknown alert format: ${partial.format}`);
      next.format = partial.format;
    }
    if (partial.clearUrl) next.url = '';
    if (typeof partial.url === 'string' && partial.url.trim() !== '') {
      const url = partial.url.trim();
      let parsed;
      try { parsed = new URL(url); } catch { throw new Error('The webhook URL is not a valid URL'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('The webhook URL must start with http:// or https://');
      next.url = url;
    }
    this.config = next;
    return this.config;
  }

  /** Should an event of this kind go out now? (enabled, wanted, and not inside the cooldown) */
  wants(event, key) {
    if (!this.config.enabled || !this.config.url) return false;
    if (event === 'direct_message' && !this.config.onDirectMessage) return false;
    if (event === 'sos' && !this.config.onSos) return false;
    const id = `${event}:${key}`;
    const last = this.lastSent.get(id) || 0;
    if (Date.now() - last < COOLDOWN_MS) return false;
    this.lastSent.set(id, Date.now());
    if (this.lastSent.size > 500) this.lastSent.clear();
    return true;
  }

  /**
   * Send one alert. `info`: { from, fromName, to, channel, text, radio, latitude, longitude }.
   * Returns { ok, status, error }; never throws.
   */
  async send(event, info = {}) {
    if (!this.config.url) return { ok: false, error: 'No webhook URL configured' };

    const who = info.fromName ? `${info.fromName} (${info.from})` : (info.from || 'unknown node');
    const text = this.config.includeText && info.text ? info.text : '';
    const title =
      event === 'sos' ? `SOS from ${info.fromName || info.from || 'the mesh'}`
      : event === 'direct_message' ? `Mesh DM from ${info.fromName || info.from}`
      : 'Mesh Bridge test alert';
    const message =
      event === 'test' ? 'Alerts from Mesh Bridge reach this destination.'
      : text ? `${who}: ${text}` : `${event === 'sos' ? 'SOS' : 'Direct message'} from ${who}`;

    let body;
    const headers = {};
    if (this.config.format === 'ntfy') {
      body = message;
      headers['Title'] = title;
      headers['Priority'] = event === 'sos' ? 'urgent' : event === 'direct_message' ? 'high' : 'default';
      headers['Tags'] = event === 'sos' ? 'sos,rotating_light' : event === 'direct_message' ? 'speech_balloon' : 'white_check_mark';
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({
        source: 'mesh-bridge',
        event,
        title,
        message,
        from: info.from,
        fromName: info.fromName,
        to: info.to,
        channel: info.channel,
        text: text || undefined,
        radio: info.radio,
        latitude: info.latitude,
        longitude: info.longitude,
        time: new Date().toISOString(),
      });
    }

    try {
      const res = await fetch(this.config.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      return { ok: true, status: res.status };
    } catch (error) {
      return { ok: false, error: error.name === 'TimeoutError' ? 'Timed out after 8 s' : error.message };
    }
  }
}
