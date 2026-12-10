import { useMemo, useState } from 'react';
import type { MeshNode, Radio } from '../types';
import { useStore } from '../store/useStore';

interface TopologyViewProps {
  nodes: MeshNode[];
  radios: Radio[];
}

type Window = '1h' | '24h' | '7d' | 'all';
const WINDOW_MS: Record<Window, number> = {
  '1h': 3600e3,
  '24h': 24 * 3600e3,
  '7d': 7 * 24 * 3600e3,
  all: Infinity,
};

const CENTER_ID = '__bridge__';
const VIEW = 52; // SVG viewBox half-size
const MAX_RADIUS = 44;

function snrColor(snr?: number): string {
  if (snr === undefined || snr === null) return '#64748b'; // slate-500
  if (snr > 5) return '#22c55e'; // green
  if (snr > 0) return '#eab308'; // yellow
  return '#ef4444'; // red
}

function hopColor(hops?: number): string {
  if (hops === undefined) return '#475569';
  return ['#22c55e', '#0ea5e9', '#a855f7', '#f97316'][Math.min(hops, 3)];
}

function hopLabel(hops?: number): string {
  if (hops === undefined) return 'Hops unknown';
  if (hops === 0) return 'Heard directly';
  return `${hops} hop${hops === 1 ? '' : 's'} away`;
}

function timeAgo(date: Date | string): string {
  const s = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/**
 * Mesh topology as seen from the bridge: the bridge's radio(s) in the middle, nodes on rings by
 * hop count, direct links coloured by SNR, and node-to-node links from Neighbor Info reports.
 */
export default function TopologyView({ nodes, radios }: TopologyViewProps) {
  const setComposeTarget = useStore(state => state.setComposeTarget);
  const [window_, setWindow] = useState<Window>('24h');
  const [selected, setSelected] = useState<string | null>(null);

  const ownIds = useMemo(
    () => new Set(radios.map(r => r.nodeInfo?.nodeId).filter((id): id is string => !!id)),
    [radios]
  );
  const bridgeName =
    radios.map(r => r.nodeInfo?.shortName || r.nodeInfo?.longName).filter(Boolean).join(' + ') || 'Bridge';

  const visible = useMemo(() => {
    const cutoff = Date.now() - WINDOW_MS[window_];
    return nodes.filter(n => !ownIds.has(n.nodeId) && new Date(n.lastHeard).getTime() >= cutoff);
  }, [nodes, ownIds, window_]);

  const layout = useMemo(() => {
    const known = visible.filter(n => typeof n.hopsAway === 'number');
    const maxHop = known.length ? Math.min(7, Math.max(...known.map(n => n.hopsAway as number))) : 0;
    const hasUnknown = visible.some(n => typeof n.hopsAway !== 'number');
    const ringCount = maxHop + 1 + (hasUnknown ? 1 : 0);
    const ringOf = (n: MeshNode) => (typeof n.hopsAway === 'number' ? Math.min(n.hopsAway, 7) + 1 : ringCount);
    const radiusOf = (ring: number) => (MAX_RADIUS * ring) / Math.max(ringCount, 1);

    const byRing = new Map<number, MeshNode[]>();
    for (const n of visible) {
      const r = ringOf(n);
      byRing.set(r, [...(byRing.get(r) || []), n]);
    }

    const pos = new Map<string, { x: number; y: number }>();
    pos.set(CENTER_ID, { x: 0, y: 0 });
    for (const [ring, list] of byRing) {
      const sorted = [...list].sort((a, b) => (a.longName || '').localeCompare(b.longName || ''));
      const radius = radiusOf(ring);
      sorted.forEach((n, i) => {
        const angle = (2 * Math.PI * i) / sorted.length + ring * 0.6 - Math.PI / 2;
        pos.set(n.nodeId, { x: radius * Math.cos(angle), y: radius * Math.sin(angle) });
      });
    }

    // Links: bridge -> directly heard nodes, plus node <-> node from Neighbor Info
    type Link = { a: string; b: string; snr?: number; kind: 'direct' | 'neighbor' };
    const links: Link[] = [];
    const seen = new Set<string>();
    const add = (a: string, b: string, snr: number | undefined, kind: Link['kind']) => {
      const key = [a, b].sort().join('|');
      if (seen.has(key) || !pos.has(a) || !pos.has(b) || a === b) return;
      seen.add(key);
      links.push({ a, b, snr, kind });
    };
    for (const n of visible) {
      if (n.hopsAway === 0) add(CENTER_ID, n.nodeId, n.snr, 'direct');
    }
    for (const n of visible) {
      for (const nb of n.neighbors || []) {
        add(n.nodeId, ownIds.has(nb.nodeId) ? CENTER_ID : nb.nodeId, nb.snr, 'neighbor');
      }
    }

    const rings = Array.from({ length: ringCount }, (_, i) => ({
      radius: radiusOf(i + 1),
      unknown: hasUnknown && i + 1 === ringCount,
    }));
    return { pos, links, rings };
  }, [visible, ownIds]);

  const groups = useMemo(() => {
    const map = new Map<string, MeshNode[]>();
    for (const n of visible) {
      const key = typeof n.hopsAway === 'number' ? String(n.hopsAway) : '?';
      map.set(key, [...(map.get(key) || []), n]);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => (a === '?' ? 1 : b === '?' ? -1 : Number(a) - Number(b)))
      .map(([key, list]) => ({
        hops: key === '?' ? undefined : Number(key),
        nodes: list.sort((a, b) => new Date(b.lastHeard).getTime() - new Date(a.lastHeard).getTime()),
      }));
  }, [visible]);

  const nodeById = useMemo(() => new Map(nodes.map(n => [n.nodeId, n])), [nodes]);
  const selectedNode = selected ? nodeById.get(selected) : undefined;
  const neighborCount = visible.filter(n => (n.neighbors || []).length > 0).length;

  const messageNode = (n: MeshNode) => {
    setComposeTarget(n.num);
    window.location.hash = '/messages';
  };

  return (
    <div className="space-y-4 md:space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <h2 className="text-3xl font-bold text-white mb-2">Topology</h2>
          <p className="text-slate-400 text-sm sm:text-base">How the mesh reaches the bridge: hops, direct links and their signal.</p>
        </div>
        <select
          value={window_}
          onChange={e => setWindow(e.target.value as Window)}
          className="input sm:w-60"
          aria-label="Nodes heard in"
        >
          <option value="1h">Heard in the last hour</option>
          <option value="24h">Heard in the last 24 h</option>
          <option value="7d">Heard in the last 7 days</option>
          <option value="all">All nodes</option>
        </select>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 md:gap-4">
        {[
          { label: 'Heard directly', value: visible.filter(n => n.hopsAway === 0).length, color: 'text-green-400' },
          { label: '1 hop', value: visible.filter(n => n.hopsAway === 1).length, color: 'text-sky-400' },
          { label: '2+ hops', value: visible.filter(n => (n.hopsAway ?? -1) >= 2).length, color: 'text-purple-400' },
          { label: 'Hops unknown', value: visible.filter(n => typeof n.hopsAway !== 'number').length, color: 'text-slate-300' },
        ].map(s => (
          <div key={s.label} className="card p-3 md:p-4">
            <div className="text-sm text-slate-400">{s.label}</div>
            <div className={`text-2xl font-bold ${s.color}`}>{s.value}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px] gap-4 md:gap-6">
        <div className="card p-2 sm:p-4">
          {visible.length === 0 ? (
            <p className="text-slate-400 text-center py-16">No nodes heard in this time window.</p>
          ) : (
            <svg
              viewBox={`${-VIEW} ${-VIEW} ${VIEW * 2} ${VIEW * 2}`}
              className="w-full max-w-[640px] mx-auto aspect-square select-none"
              role="img"
              aria-label="Mesh topology diagram"
            >
              {layout.rings.map((r, i) => (
                <circle
                  key={i}
                  r={r.radius}
                  fill="none"
                  stroke="#334155"
                  strokeWidth={0.25}
                  strokeDasharray={r.unknown ? '1 1' : undefined}
                />
              ))}
              {layout.links.map(l => {
                const a = layout.pos.get(l.a)!;
                const b = layout.pos.get(l.b)!;
                const highlight = selected && (l.a === selected || l.b === selected);
                return (
                  <line
                    key={`${l.a}-${l.b}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={snrColor(l.snr)}
                    strokeWidth={highlight ? 0.9 : 0.45}
                    strokeOpacity={selected && !highlight ? 0.25 : 0.85}
                    strokeDasharray={l.kind === 'neighbor' ? '1.2 0.8' : undefined}
                  />
                );
              })}

              {/* The bridge */}
              <g>
                <circle r={4.2} fill="#0284c7" stroke="#e0f2fe" strokeWidth={0.5} />
                <text y={7.6} textAnchor="middle" fontSize={2.8} fill="#e2e8f0" fontWeight={700}>
                  {bridgeName}
                </text>
              </g>

              {visible.map(n => {
                const p = layout.pos.get(n.nodeId);
                if (!p) return null;
                const isSel = n.nodeId === selected;
                return (
                  <g
                    key={n.nodeId}
                    transform={`translate(${p.x} ${p.y})`}
                    onClick={() => setSelected(isSel ? null : n.nodeId)}
                    className="cursor-pointer"
                    role="button"
                    aria-label={`${n.longName}, ${hopLabel(n.hopsAway)}`}
                  >
                    {/* Large invisible tap target (about 44 px on a phone) */}
                    <circle r={5.8} fill="transparent" />
                    <circle
                      r={isSel ? 3.4 : 2.6}
                      fill={hopColor(n.hopsAway)}
                      stroke={isSel ? '#ffffff' : '#0f172a'}
                      strokeWidth={isSel ? 0.7 : 0.4}
                    />
                    <text y={5.6} textAnchor="middle" fontSize={2.5} fill={isSel ? '#ffffff' : '#cbd5e1'}>
                      {n.shortName && n.shortName !== '????' ? n.shortName : n.nodeId.slice(-4)}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}

          <div className="flex flex-wrap gap-x-4 gap-y-1 justify-center text-xs text-slate-400 mt-2">
            <span><span className="inline-block w-4 h-0.5 bg-green-500 align-middle mr-1" />SNR &gt; 5 dB</span>
            <span><span className="inline-block w-4 h-0.5 bg-yellow-500 align-middle mr-1" />0–5 dB</span>
            <span><span className="inline-block w-4 h-0.5 bg-red-500 align-middle mr-1" />below 0 dB</span>
            <span><span className="inline-block w-4 border-t border-dashed border-slate-300 align-middle mr-1" />Neighbor Info link</span>
          </div>
        </div>

        <div className="space-y-4">
          {selectedNode ? (
            <div className="card p-4 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-lg font-bold text-white truncate">{selectedNode.longName}</h3>
                  <p className="text-xs font-mono text-slate-400">{selectedNode.nodeId} · {selectedNode.hwModel}</p>
                </div>
                <button
                  onClick={() => setSelected(null)}
                  className="w-11 h-11 -mr-2 -mt-2 flex items-center justify-center text-slate-400"
                  aria-label="Close details"
                >
                  ✕
                </button>
              </div>
              <dl className="grid grid-cols-2 gap-2 text-sm">
                <dt className="text-slate-400">Path</dt>
                <dd className="text-white">{hopLabel(selectedNode.hopsAway)}</dd>
                <dt className="text-slate-400">SNR{selectedNode.hopsAway === 0 ? ' (direct)' : ''}</dt>
                <dd className="text-white">{selectedNode.snr != null ? `${selectedNode.snr.toFixed(1)} dB` : '–'}</dd>
                <dt className="text-slate-400">Last heard</dt>
                <dd className="text-white">{timeAgo(selectedNode.lastHeard)}</dd>
              </dl>
              {(selectedNode.neighbors || []).length > 0 && (
                <div>
                  <p className="text-sm text-slate-400 mb-1">Hears directly (Neighbor Info)</p>
                  <ul className="text-sm space-y-1">
                    {(selectedNode.neighbors || []).map(nb => (
                      <li key={nb.nodeId} className="flex justify-between gap-2">
                        <span className="truncate text-white">
                          {ownIds.has(nb.nodeId) ? bridgeName : nodeById.get(nb.nodeId)?.longName || nb.nodeId}
                        </span>
                        <span style={{ color: snrColor(nb.snr) }}>{nb.snr != null ? `${nb.snr.toFixed(1)} dB` : ''}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <button className="btn-primary w-full" onClick={() => messageNode(selectedNode)}>
                Send a direct message
              </button>
            </div>
          ) : (
            <div className="card p-4 text-sm text-slate-400">Tap a node to see its path and signal.</div>
          )}

          <div className="card p-4 text-xs text-slate-400 space-y-2">
            <p>
              Hops come from the radio’s node database and from every packet the bridge hears
              (hop start − hops left). SNR on a direct link is how well the bridge hears that node.
            </p>
            <p>
              Links between other nodes appear only for nodes that send <strong>Neighbor Info</strong> (a
              Meshtastic module, off by default). {neighborCount > 0 ? `${neighborCount} node(s) do.` : 'None heard yet.'}
            </p>
          </div>
        </div>
      </div>

      {/* The same as a list: easier to read on a phone */}
      <div className="space-y-4">
        {groups.map(g => (
          <div key={g.hops ?? 'unknown'}>
            <h3 className="text-sm font-semibold text-slate-400 uppercase tracking-wider mb-2">
              {hopLabel(g.hops)} ({g.nodes.length})
            </h3>
            <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
              {g.nodes.map(n => (
                <li key={n.nodeId}>
                  <button
                    onClick={() => setSelected(n.nodeId)}
                    className={`card w-full min-h-[44px] px-3 py-2 text-left flex items-center gap-3 ${
                      n.nodeId === selected ? 'border-primary-500' : ''
                    }`}
                  >
                    <span className="w-3 h-3 rounded-full flex-shrink-0" style={{ background: hopColor(n.hopsAway) }} />
                    <span className="flex-1 min-w-0">
                      <span className="block truncate text-white">{n.longName}</span>
                      <span className="block text-xs text-slate-400">
                        {n.snr != null ? `SNR ${n.snr.toFixed(1)} dB · ` : ''}
                        {timeAgo(n.lastHeard)}
                        {(n.neighbors || []).length > 0 ? ` · hears ${(n.neighbors || []).length}` : ''}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
