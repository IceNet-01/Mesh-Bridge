import { useEffect, useState } from 'react';
import { Card } from './ui/Card';
import { useStore } from '../store/useStore';

interface AlertConfig {
  enabled: boolean;
  format: 'json' | 'ntfy';
  onDirectMessage: boolean;
  onSos: boolean;
  includeText: boolean;
  urlSet: boolean;
  urlHint: string;
}

const EMPTY: AlertConfig = {
  enabled: false,
  format: 'json',
  onDirectMessage: true,
  onSos: true,
  includeText: true,
  urlSet: false,
  urlHint: '',
};

/**
 * Phone alerts: the bridge POSTs direct messages and #sos calls to one webhook URL
 * (a Home Assistant webhook automation, an ntfy topic, or anything that takes a JSON POST).
 */
export default function AlertSettings() {
  const manager = useStore(state => state.manager);
  const bridgeConnected = useStore(state => state.bridgeConnected);

  const [config, setConfig] = useState<AlertConfig>(EMPTY);
  const [url, setUrl] = useState(''); // empty = keep the saved URL
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridgeConnected || !manager.isConnected()) return;

    const onMessage = ((event: MessageEvent) => {
      let data: any;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (data.type === 'alerts-config') {
        setConfig({ ...EMPTY, ...data.config });
        setLoading(false);
      } else if (data.type === 'alerts-saved') {
        setBusy(false);
        setStatus(data.success ? { kind: 'ok', text: 'Saved.' } : { kind: 'error', text: data.error || 'Could not save' });
        if (data.success) setUrl('');
      } else if (data.type === 'alerts-test-result') {
        setBusy(false);
        setStatus(
          data.ok
            ? { kind: 'ok', text: `Test alert delivered (HTTP ${data.status}).` }
            : { kind: 'error', text: `Test alert failed: ${data.error}` }
        );
      }
    }) as EventListener;

    manager.addEventListener('message', onMessage);
    manager.send({ type: 'alerts-get-config' });
    return () => manager.removeEventListener('message', onMessage);
  }, [manager, bridgeConnected]);

  const save = (extra: Record<string, unknown> = {}) => {
    setBusy(true);
    setStatus(null);
    manager.send({
      type: 'alerts-set-config',
      config: {
        enabled: config.enabled,
        format: config.format,
        onDirectMessage: config.onDirectMessage,
        onSos: config.onSos,
        includeText: config.includeText,
        ...(url.trim() ? { url: url.trim() } : {}),
        ...extra,
      },
    });
  };

  const test = () => {
    setBusy(true);
    setStatus(null);
    manager.send({ type: 'alerts-test' });
  };

  const toggle = (key: 'enabled' | 'onDirectMessage' | 'onSos' | 'includeText', label: string, hint: string) => (
    <label className="flex items-start gap-3 min-h-[44px] py-2 cursor-pointer">
      <input
        type="checkbox"
        checked={config[key]}
        onChange={e => setConfig({ ...config, [key]: e.target.checked })}
        className="mt-1 w-5 h-5 accent-primary-500 flex-shrink-0"
      />
      <span>
        <span className="block text-white font-medium">{label}</span>
        <span className="block text-sm text-slate-400">{hint}</span>
      </span>
    </label>
  );

  if (!bridgeConnected) {
    return <Card><p className="text-slate-400">Connect to the bridge server to set up alerts.</p></Card>;
  }

  return (
    <div className="space-y-4 md:space-y-6">
      <div>
        <h2 className="text-3xl font-bold text-white mb-2">Phone Alerts</h2>
        <p className="text-slate-400">
          Get a notification when someone sends the bridge a direct message, or calls #sos on the mesh.
        </p>
      </div>

      <Card>
        {loading ? (
          <p className="text-slate-400">Loading…</p>
        ) : (
          <div className="space-y-4">
            {toggle('enabled', 'Send alerts', 'Master switch for the webhook below.')}

            <div className="form-group">
              <label className="form-label" htmlFor="alert-url">Webhook URL</label>
              <input
                id="alert-url"
                type="url"
                inputMode="url"
                autoComplete="off"
                value={url}
                onChange={e => setUrl(e.target.value)}
                placeholder={config.urlSet ? `Saved: ${config.urlHint} (leave empty to keep)` : 'http://homeassistant.local:8123/api/webhook/<your-id>'}
                className="input w-full"
              />
              <p className="text-xs text-slate-500">
                Kept on the bridge only; dashboards just see the host. It can contain a secret
                (a Home Assistant webhook id or an ntfy topic).
                {config.urlSet && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="underline text-slate-400 min-h-[44px]"
                      onClick={() => save({ clearUrl: true })}
                      disabled={busy}
                    >
                      Remove the saved URL
                    </button>
                  </>
                )}
              </p>
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="alert-format">Format</label>
              <select
                id="alert-format"
                value={config.format}
                onChange={e => setConfig({ ...config, format: e.target.value as AlertConfig['format'] })}
                className="input w-full"
              >
                <option value="json">JSON (Home Assistant webhook, Node-RED, …)</option>
                <option value="ntfy">ntfy topic</option>
              </select>
            </div>

            <div className="border-t border-slate-700 pt-2">
              {toggle('onDirectMessage', 'Direct messages', 'A text addressed to one of the bridge’s radios (bot commands like #weather are skipped).')}
              {toggle('onSos', 'SOS', '“#sos” anywhere in a text, or an SOS waypoint. Sent even on a filtered public channel.')}
              {toggle('includeText', 'Include the message text', 'Off: the alert only says who sent something.')}
            </div>

            <div className="flex flex-wrap gap-2">
              <button className="btn-primary" onClick={() => save()} disabled={busy}>
                Save
              </button>
              <button className="btn-secondary" onClick={test} disabled={busy || !config.urlSet}>
                Send a test alert
              </button>
            </div>

            {status && (
              <div className={status.kind === 'ok' ? 'alert-success' : 'alert-error'} role="status">
                {status.text}
              </div>
            )}
          </div>
        )}
      </Card>

      <Card>
        <h3 className="card-title mb-3">Setting up a destination</h3>
        <div className="space-y-4 text-sm text-slate-300">
          <div>
            <p className="font-semibold text-white">Home Assistant</p>
            <ol className="list-decimal ml-5 space-y-1 mt-1">
              <li>Install the Home Assistant Companion app on the phone and sign in to your Home Assistant.</li>
              <li>
                In Home Assistant, create an automation with a <strong>Webhook</strong> trigger (keep “Only
                accessible from the local network” on) and note its webhook id.
              </li>
              <li>
                Action: <code>notify.mobile_app_&lt;your phone&gt;</code> with title{' '}
                <code>{'{{ trigger.json.title }}'}</code> and message <code>{'{{ trigger.json.message }}'}</code>.
              </li>
              <li>
                Here: URL <code>http://&lt;home-assistant&gt;:8123/api/webhook/&lt;webhook id&gt;</code>, format JSON,
                Save, then “Send a test alert”.
              </li>
            </ol>
          </div>
          <div>
            <p className="font-semibold text-white">ntfy</p>
            <p className="mt-1">
              URL <code>http(s)://&lt;ntfy server&gt;/&lt;topic&gt;</code>, format ntfy, and subscribe to the same topic
              in the ntfy app. SOS alerts use priority “urgent”.
            </p>
          </div>
          <p className="text-slate-400">
            The JSON body has <code>event</code> (direct_message, sos, test), <code>title</code>, <code>message</code>,{' '}
            <code>from</code>, <code>fromName</code>, <code>text</code>, <code>channel</code>, <code>radio</code> and{' '}
            <code>time</code>. At most one alert per sender and event every 15 seconds.
          </p>
        </div>
      </Card>
    </div>
  );
}
