import { useEffect, useState } from 'react';
import { Card } from './ui/Card';
import { useStore } from '../store/useStore';

interface WeatherConfig {
  enabled: boolean;
  zones: string[];
  point: { lat: number; lon: number } | null;
  minSeverity: 'Extreme' | 'Severe' | 'Moderate' | 'Minor';
  includeWarnings: boolean;
  includeWatches: boolean;
  includeAdvisories: boolean;
  announceUpdates: boolean;
  announceCancels: boolean;
  channel: number;
  radioId: string | null;
  pollMinutes: number;
  maxPerHour: number;
  minSpacingSeconds: number;
  timeZone: string | null;
}

interface LogEntry {
  time: string;
  id: string;
  kind: 'new' | 'update' | 'cancel';
  event: string;
  text: string;
  status: string;
}

interface WeatherState {
  config: WeatherConfig;
  log: LogEntry[];
  lastPoll: string | null;
  lastError: string | null;
  queued: number;
}

/**
 * Automatic NWS alerts, run by the bridge server (not this browser): the bridge polls NWS for
 * the configured zones and broadcasts new alerts to the mesh, with or without a dashboard open.
 */
export default function AutoWeatherAlerts() {
  const manager = useStore(state => state.manager);
  const bridgeConnected = useStore(state => state.bridgeConnected);
  const radios = useStore(state => state.radios);

  const [state, setState] = useState<WeatherState | null>(null);
  const [form, setForm] = useState<WeatherConfig | null>(null);
  const [zonesText, setZonesText] = useState('');
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [preview, setPreview] = useState<{ active: number; wouldSend: { kind: string; text: string }[] } | null>(null);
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
      if (data.type === 'weather-auto-state') {
        setState(data.state);
        setForm(prev => prev ?? data.state.config);
        setZonesText(prev => (prev === '' ? (data.state.config.zones || []).join(', ') : prev));
      } else if (data.type === 'weather-auto-saved') {
        setBusy(false);
        setStatus(data.success ? { kind: 'ok', text: 'Saved.' } : { kind: 'error', text: data.error });
      } else if (data.type === 'weather-auto-check-result') {
        setBusy(false);
        if (data.success) setPreview({ active: data.active, wouldSend: data.wouldSend || [] });
        else setStatus({ kind: 'error', text: `Check failed: ${data.error}` });
      }
    }) as EventListener;
    manager.addEventListener('message', onMessage);
    manager.send({ type: 'weather-auto-get' });
    return () => manager.removeEventListener('message', onMessage);
  }, [manager, bridgeConnected]);

  if (!bridgeConnected) {
    return <Card><p className="text-slate-400">Connect to the bridge server to set up automatic alerts.</p></Card>;
  }
  if (!form || !state) {
    return <Card><p className="text-slate-400">Loading…</p></Card>;
  }

  const set = <K extends keyof WeatherConfig>(key: K, value: WeatherConfig[K]) => setForm({ ...form, [key]: value });

  const save = () => {
    setBusy(true);
    setStatus(null);
    manager.send({
      type: 'weather-auto-set-config',
      config: { ...form, zones: zonesText.split(',').map(z => z.trim()).filter(Boolean) },
    });
  };

  const check = () => {
    setBusy(true);
    setStatus(null);
    setPreview(null);
    manager.send({ type: 'weather-auto-check' });
  };

  const toggle = (key: 'enabled' | 'includeWarnings' | 'includeWatches' | 'includeAdvisories' | 'announceUpdates' | 'announceCancels', label: string, hint?: string) => (
    <label className="flex items-start gap-3 min-h-[44px] py-1 cursor-pointer">
      <input type="checkbox" checked={form[key]} onChange={e => set(key, e.target.checked)} className="mt-1 w-5 h-5 accent-primary-500 flex-shrink-0" />
      <span>
        <span className="block text-white text-sm font-medium">{label}</span>
        {hint && <span className="block text-xs text-slate-400">{hint}</span>}
      </span>
    </label>
  );

  const connected = radios.filter(r => r.status === 'connected');

  return (
    <Card>
      <div className="space-y-4">
        <div>
          <h3 className="text-lg font-bold text-white">Automatic alerts (bridge server)</h3>
          <p className="text-sm text-slate-400">
            The bridge checks the National Weather Service for your area and broadcasts new alerts to the mesh by itself,
            with or without a dashboard open. Each alert is sent once (updates and cancellations get a short follow-up).
          </p>
        </div>

        {toggle('enabled', 'Broadcast alerts automatically')}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="form-group">
            <label className="form-label" htmlFor="wx-zones">NWS zone / county codes</label>
            <input
              id="wx-zones"
              value={zonesText}
              onChange={e => setZonesText(e.target.value)}
              placeholder="e.g. XXZ000, XXC000"
              className="input w-full"
              autoComplete="off"
            />
            <p className="text-xs text-slate-500">
              Find yours at alerts.weather.gov (zone and county lists). Kept in bridge-config.json only.
            </p>
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="wx-sev">Severity floor</label>
            <select id="wx-sev" value={form.minSeverity} onChange={e => set('minSeverity', e.target.value as WeatherConfig['minSeverity'])} className="input w-full">
              <option value="Extreme">Extreme only</option>
              <option value="Severe">Severe and above</option>
              <option value="Moderate">Moderate and above</option>
              <option value="Minor">Everything</option>
            </select>
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="wx-ch">Channel</label>
            <select id="wx-ch" value={form.channel} onChange={e => set('channel', parseInt(e.target.value, 10))} className="input w-full">
              {[0, 1, 2, 3, 4, 5, 6, 7].map(c => <option key={c} value={c}>Channel {c}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="wx-radio">Radio</label>
            <select id="wx-radio" value={form.radioId ?? ''} onChange={e => set('radioId', e.target.value || null)} className="input w-full">
              <option value="">First connected radio</option>
              {connected.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6">
          {toggle('includeWarnings', 'All warnings', 'Every "… Warning", whatever its severity')}
          {toggle('includeWatches', 'Watches', 'Off by default')}
          {toggle('includeAdvisories', 'Advisories', 'Off by default (unless at or above the floor)')}
          {toggle('announceUpdates', 'Announce updates')}
          {toggle('announceCancels', 'Announce cancellations')}
        </div>

        <p className="text-xs text-slate-500">
          At most {form.maxPerHour} broadcasts per hour, {form.minSpacingSeconds} s apart; checked every {form.pollMinutes} min.
        </p>

        <div className="flex flex-wrap gap-2">
          <button className="btn-primary" onClick={save} disabled={busy}>Save</button>
          <button className="btn-secondary" onClick={check} disabled={busy}>Check now (no broadcast)</button>
        </div>

        {status && <div className={status.kind === 'ok' ? 'alert-success' : 'alert-error'} role="status">{status.text}</div>}

        {preview && (
          <div className="alert-info">
            <p className="font-medium">{preview.active} active alert(s) for this area right now.</p>
            {preview.wouldSend.length === 0 ? (
              <p className="text-sm">Nothing new would be broadcast.</p>
            ) : (
              <ul className="text-sm list-disc ml-5 mt-1 space-y-1">
                {preview.wouldSend.map((w, i) => <li key={i}><span className="text-slate-400">{w.kind}:</span> {w.text}</li>)}
              </ul>
            )}
          </div>
        )}

        <div className="text-xs text-slate-500">
          {state.lastPoll ? `Last check: ${new Date(state.lastPoll).toLocaleString()}` : 'Not checked yet'}
          {state.lastError && <span className="text-red-400"> · Last error: {state.lastError}</span>}
          {state.queued > 0 && <span> · {state.queued} waiting to be sent</span>}
        </div>

        <div>
          <h4 className="text-sm font-semibold text-slate-300 mb-2">Alerts sent</h4>
          {state.log.length === 0 ? (
            <p className="text-sm text-slate-500">None yet.</p>
          ) : (
            <ul className="space-y-2">
              {state.log.map((entry, i) => (
                <li key={`${entry.id}-${i}`} className="p-2 rounded bg-slate-900/50 text-sm">
                  <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-400">
                    <span>{new Date(entry.time).toLocaleString()} · {entry.kind}</span>
                    <span className={entry.status.startsWith('not') || entry.status.startsWith('expired') ? 'text-yellow-400' : 'text-green-400'}>{entry.status}</span>
                  </div>
                  <p className="text-white mt-1 break-words">{entry.text}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Card>
  );
}
