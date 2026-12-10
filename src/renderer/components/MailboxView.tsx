import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../store/useStore';
import type { MeshNode, Radio } from '../types';

interface MailboxItem {
  id: string;
  to: number;
  toId: string;
  toName: string;
  from: number | 'dashboard';
  fromName: string;
  text: string;
  source: 'mesh' | 'dashboard' | 'held-dm';
  created: string;
  expires: string;
  attempts: number;
  status: 'waiting' | 'delivering' | 'delivered' | 'failed' | 'expired' | 'cancelled';
  lastError: string | null;
  deliveredAt: string | null;
}

interface MailboxConfig {
  enabled: boolean;
  maxPerNode: number;
  ttlDays: number;
  maxAttempts: number;
  retryMinutes: number;
  notifySender: boolean;
  holdFailedDMs: boolean;
}

interface MailboxViewProps {
  nodes: MeshNode[];
  radios: Radio[];
}

const STATUS_STYLE: Record<MailboxItem['status'], string> = {
  waiting: 'bg-blue-900/50 text-blue-300 border-blue-700/50',
  delivering: 'bg-purple-900/50 text-purple-300 border-purple-700/50',
  delivered: 'bg-green-900/50 text-green-300 border-green-700/50',
  failed: 'bg-red-900/50 text-red-300 border-red-700/50',
  expired: 'bg-slate-800 text-slate-400 border-slate-600',
  cancelled: 'bg-slate-800 text-slate-400 border-slate-600',
};

function timeAgo(iso: string) {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/**
 * Store-and-forward: messages the bridge holds for nodes that are out of range, delivered as
 * direct messages when the node is next heard.
 */
export default function MailboxView({ nodes, radios }: MailboxViewProps) {
  const manager = useStore(state => state.manager);
  const bridgeConnected = useStore(state => state.bridgeConnected);

  const [items, setItems] = useState<MailboxItem[]>([]);
  const [config, setConfig] = useState<MailboxConfig | null>(null);
  const [to, setTo] = useState<string>('');
  const [text, setText] = useState('');
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const ownIds = useMemo(() => new Set(radios.map(r => r.nodeInfo?.nodeId).filter(Boolean)), [radios]);
  const recipients = useMemo(
    () => nodes.filter(n => typeof n.num === 'number' && !ownIds.has(n.nodeId))
      .sort((a, b) => (a.longName || '').localeCompare(b.longName || '')),
    [nodes, ownIds]
  );

  useEffect(() => {
    if (!bridgeConnected || !manager.isConnected()) return;
    const onMessage = ((event: MessageEvent) => {
      let data: any;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (data.type === 'mailbox-state') {
        setItems(data.state.items);
        setConfig(data.state.config);
      } else if (data.type === 'mailbox-added') {
        setStatus(data.success ? { kind: 'ok', text: 'Queued. It is delivered as a direct message when the node is heard.' } : { kind: 'error', text: data.error });
        if (data.success) setText('');
      }
    }) as EventListener;
    manager.addEventListener('message', onMessage);
    manager.send({ type: 'mailbox-get' });
    return () => manager.removeEventListener('message', onMessage);
  }, [manager, bridgeConnected]);

  const queue = () => {
    if (!to || !text.trim()) return;
    setStatus(null);
    manager.send({ type: 'mailbox-add', to: parseInt(to, 10), text: text.trim() });
  };

  const setOption = (key: 'enabled' | 'notifySender' | 'holdFailedDMs', value: boolean) => {
    manager.send({ type: 'mailbox-set-config', config: { [key]: value } });
  };

  const waiting = items.filter(i => i.status === 'waiting' || i.status === 'delivering');
  const done = items.filter(i => i.status !== 'waiting' && i.status !== 'delivering');

  const row = (item: MailboxItem) => (
    <li key={item.id} className="card p-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-medium text-white">To {item.toName}</span>
        <span className="text-xs text-slate-500 font-mono">{item.toId}</span>
        <span className={`badge border ${STATUS_STYLE[item.status]}`}>{item.status}</span>
        <span className="ml-auto text-xs text-slate-400">{timeAgo(item.created)}</span>
      </div>
      <p className="mt-1 text-slate-200 break-words">{item.text}</p>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
        <span>from {item.fromName}{item.source === 'held-dm' ? ' (held DM)' : ''}</span>
        {item.attempts > 0 && <span>{item.attempts} attempt{item.attempts === 1 ? '' : 's'}</span>}
        {item.lastError && item.status !== 'delivered' && <span className="text-yellow-400">last: {item.lastError}</span>}
        {item.deliveredAt && <span className="text-green-400">delivered {timeAgo(item.deliveredAt)}</span>}
        {item.status === 'waiting' && (
          <button
            className="ml-auto min-h-[44px] -my-2 px-3 text-red-300 active:text-red-200"
            onClick={() => manager.send({ type: 'mailbox-cancel', id: item.id })}
          >
            Cancel
          </button>
        )}
      </div>
    </li>
  );

  return (
    <div className="space-y-4 md:space-y-6">
      <div>
        <h2 className="text-3xl font-bold text-white mb-2">Mailbox</h2>
        <p className="text-slate-400 text-sm sm:text-base">
          Messages held for nodes that are out of range. The bridge delivers each one as a direct message the next time it
          hears that node. From a radio: <code className="text-slate-300">#msg &lt;shortname|!id&gt; &lt;text&gt;</code>
        </p>
      </div>

      <div className="card p-4 space-y-3">
        <h3 className="text-lg font-semibold text-white">Hold a message</h3>
        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] gap-2">
          <select value={to} onChange={e => setTo(e.target.value)} className="input w-full" aria-label="Recipient">
            <option value="">Recipient…</option>
            {recipients.map(n => (
              <option key={n.nodeId} value={n.num}>{n.longName || n.shortName} ({n.nodeId})</option>
            ))}
          </select>
          <input
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && queue()}
            maxLength={160}
            placeholder="Message (up to 160 characters)"
            className="input w-full"
            aria-label="Message text"
          />
          <button className="btn-primary" onClick={queue} disabled={!to || !text.trim()}>Hold</button>
        </div>
        {status && <div className={status.kind === 'ok' ? 'alert-success' : 'alert-error'} role="status">{status.text}</div>}
        {config && (
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-slate-300">
            {([
              ['enabled', 'Store-and-forward on'],
              ['notifySender', 'Tell mesh senders when delivered'],
              ['holdFailedDMs', 'Hold dashboard DMs that fail'],
            ] as const).map(([key, label]) => (
              <label key={key} className="flex items-center gap-2 min-h-[44px] cursor-pointer">
                <input type="checkbox" checked={config[key]} onChange={e => setOption(key, e.target.checked)} className="w-5 h-5 accent-primary-500" />
                {label}
              </label>
            ))}
          </div>
        )}
        {config && (
          <p className="text-xs text-slate-500">
            Up to {config.maxPerNode} waiting per node; kept {config.ttlDays} days; up to {config.maxAttempts} delivery attempts,
            at most one every {config.retryMinutes} min per node.
          </p>
        )}
      </div>

      <div>
        <h3 className="text-sm font-semibold text-slate-400 uppercase tracking-wider mb-2">Waiting ({waiting.length})</h3>
        {waiting.length === 0 ? <p className="text-sm text-slate-500">Nothing waiting.</p> : <ul className="space-y-2">{waiting.map(row)}</ul>}
      </div>

      {done.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold text-slate-400 uppercase tracking-wider mb-2">Last 24 hours</h3>
          <ul className="space-y-2">{done.map(row)}</ul>
        </div>
      )}
    </div>
  );
}
