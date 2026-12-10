import { useState } from 'react';
import { useStore } from '../store/useStore';
import type { MeshNode, Radio } from '../types';
import { NodeDetailModal } from './NodeDetailModal';

interface NodeListProps {
  nodes: MeshNode[];
  radios: Radio[];
}

type SortField = 'longName' | 'lastHeard' | 'hwModel' | 'position' | 'batteryLevel';
type SortDirection = 'asc' | 'desc';

function NodeList({ nodes, radios }: NodeListProps) {
  const deleteNode = useStore(state => state.deleteNode);
  const clearAllNodes = useStore(state => state.clearAllNodes);
  const setComposeTarget = useStore(state => state.setComposeTarget);

  // Open Messages with this node as the direct-message recipient
  const messageNode = (node: MeshNode) => {
    setComposeTarget(node.num);
    window.location.hash = '/messages';
  };

  const [searchTerm, setSearchTerm] = useState('');
  const [sortField, setSortField] = useState<SortField>('lastHeard');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const [filterHasGPS, setFilterHasGPS] = useState<'all' | 'gps' | 'no-gps'>('all');
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [selectedNode, setSelectedNode] = useState<MeshNode | null>(null);

  const handleDeleteNode = (nodeId: string, nodeName: string) => {
    if (confirm(`Delete node "${nodeName}" (${nodeId}) from database?`)) {
      deleteNode(nodeId);
    }
  };

  const handleClearAll = () => {
    if (showClearConfirm) {
      clearAllNodes();
      setShowClearConfirm(false);
    } else {
      setShowClearConfirm(true);
      setTimeout(() => setShowClearConfirm(false), 3000);
    }
  };

  const isRadio = (nodeId: string) => {
    return radios.some(r => r.nodeInfo?.nodeId === nodeId);
  };

  const formatTimeAgo = (date: Date) => {
    const seconds = Math.floor((new Date().getTime() - date.getTime()) / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  };

  const formatDateTime = (date: Date) => {
    return date.toLocaleString();
  };

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('desc');
    }
  };

  const filteredAndSortedNodes = nodes
    .filter(node => {
      // Filter by search term
      if (searchTerm) {
        const search = searchTerm.toLowerCase();
        return (
          node.longName.toLowerCase().includes(search) ||
          node.shortName.toLowerCase().includes(search) ||
          node.nodeId.toLowerCase().includes(search) ||
          node.hwModel.toLowerCase().includes(search)
        );
      }
      return true;
    })
    .filter(node => {
      // Filter by GPS
      if (filterHasGPS === 'gps') return !!node.position;
      if (filterHasGPS === 'no-gps') return !node.position;
      return true;
    })
    .sort((a, b) => {
      let aVal: any;
      let bVal: any;

      switch (sortField) {
        case 'longName':
          aVal = a.longName.toLowerCase();
          bVal = b.longName.toLowerCase();
          break;
        case 'lastHeard':
          aVal = a.lastHeard.getTime();
          bVal = b.lastHeard.getTime();
          break;
        case 'hwModel':
          aVal = a.hwModel.toLowerCase();
          bVal = b.hwModel.toLowerCase();
          break;
        case 'position':
          aVal = a.position ? 1 : 0;
          bVal = b.position ? 1 : 0;
          break;
        case 'batteryLevel':
          aVal = a.batteryLevel ?? -1;
          bVal = b.batteryLevel ?? -1;
          break;
        default:
          return 0;
      }

      if (aVal < bVal) return sortDirection === 'asc' ? -1 : 1;
      if (aVal > bVal) return sortDirection === 'asc' ? 1 : -1;
      return 0;
    });

  const nodesWithGPS = nodes.filter(n => n.position).length;
  const nodesWithoutGPS = nodes.length - nodesWithGPS;

  return (
    <div className="space-y-4 md:space-y-6">
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-start gap-3">
        <div>
          <h2 className="text-3xl font-bold text-white mb-2">Node Database</h2>
          <p className="text-slate-400 text-sm sm:text-base">
            Complete history of all mesh nodes seen by the bridge (180-day retention)
          </p>
        </div>
        <button
          onClick={handleClearAll}
          className={`self-start min-h-[44px] px-4 py-2 rounded-lg font-medium transition-all whitespace-nowrap ${
            showClearConfirm
              ? 'bg-red-600 text-white hover:bg-red-700'
              : 'bg-slate-800 text-slate-400 hover:text-white hover:bg-slate-700'
          }`}
        >
          {showClearConfirm ? '⚠️ Click again to confirm' : '🗑️ Clear All Nodes'}
        </button>
      </div>

      {/* Statistics Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 md:gap-4">
        <div className="card p-3 md:p-4">
          <div className="text-sm text-slate-400 mb-1">Total Nodes</div>
          <div className="text-2xl font-bold text-white">{nodes.length}</div>
        </div>
        <div className="card p-3 md:p-4">
          <div className="text-sm text-slate-400 mb-1">With GPS</div>
          <div className="text-2xl font-bold text-green-400">{nodesWithGPS}</div>
        </div>
        <div className="card p-3 md:p-4">
          <div className="text-sm text-slate-400 mb-1">Without GPS</div>
          <div className="text-2xl font-bold text-slate-400">{nodesWithoutGPS}</div>
        </div>
        <div className="card p-3 md:p-4">
          <div className="text-sm text-slate-400 mb-1">Connected Radios</div>
          <div className="text-2xl font-bold text-primary-400">
            {radios.filter(r => r.status === 'connected').length}
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-col md:flex-row md:flex-wrap md:items-center gap-2 md:gap-4">
        <div className="flex gap-2">
          <button
            onClick={() => setFilterHasGPS('all')}
            className={`flex-1 md:flex-none min-h-[44px] px-3 md:px-4 py-2 rounded-lg text-sm md:text-base font-medium transition-all whitespace-nowrap ${
              filterHasGPS === 'all' ? 'bg-primary-600 text-white' : 'bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            All<span className="hidden sm:inline"> Nodes</span> ({nodes.length})
          </button>
          <button
            onClick={() => setFilterHasGPS('gps')}
            className={`flex-1 md:flex-none min-h-[44px] px-3 md:px-4 py-2 rounded-lg text-sm md:text-base font-medium transition-all whitespace-nowrap ${
              filterHasGPS === 'gps' ? 'bg-primary-600 text-white' : 'bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            With GPS ({nodesWithGPS})
          </button>
          <button
            onClick={() => setFilterHasGPS('no-gps')}
            className={`flex-1 md:flex-none min-h-[44px] px-3 md:px-4 py-2 rounded-lg text-sm md:text-base font-medium transition-all whitespace-nowrap ${
              filterHasGPS === 'no-gps' ? 'bg-primary-600 text-white' : 'bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            No GPS ({nodesWithoutGPS})
          </button>
        </div>

        <div className="flex gap-2 flex-1 md:min-w-[200px]">
          <input
            type="search"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search nodes..."
            className="input w-full min-w-0"
            aria-label="Search nodes"
          />
          {/* Sorting on phones (the table headers sort on larger screens) */}
          <select
            value={`${sortField}:${sortDirection}`}
            onChange={(e) => {
              const [field, dir] = e.target.value.split(':');
              setSortField(field as SortField);
              setSortDirection(dir as SortDirection);
            }}
            className="input md:hidden w-36 flex-shrink-0"
            aria-label="Sort nodes"
          >
            <option value="lastHeard:desc">Recent first</option>
            <option value="longName:asc">Name A-Z</option>
            <option value="batteryLevel:asc">Low battery</option>
            <option value="hwModel:asc">Hardware</option>
            <option value="position:desc">GPS first</option>
          </select>
        </div>
      </div>

      {/* Nodes as cards (phones) */}
      <ul className="md:hidden space-y-2">
        {filteredAndSortedNodes.length === 0 ? (
          <li className="card p-8 text-center text-slate-400">No nodes to display</li>
        ) : (
          filteredAndSortedNodes.map((node) => (
            <li key={node.nodeId} className="relative">
              <button
                onClick={() => setSelectedNode(node)}
                className="card p-3 w-full text-left active:bg-slate-800 transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="w-10 h-10 flex-shrink-0 rounded-full bg-slate-700 flex items-center justify-center text-xs font-bold text-white">
                    {node.shortName || '?'}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block truncate font-medium text-white">
                      {node.longName}
                      {isRadio(node.nodeId) && <span className="badge-primary ml-2 align-middle">Radio</span>}
                    </span>
                    <span className="block truncate text-xs text-slate-500 font-mono">
                      {node.nodeId} · {node.hwModel}
                    </span>
                  </span>
                  <span className="flex-shrink-0 text-xs text-slate-400">{formatTimeAgo(node.lastHeard)}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400 pl-12 pr-12">
                  {node.batteryLevel != null && (
                    <span className={
                      node.batteryLevel > 50 ? 'text-green-400' : node.batteryLevel > 20 ? 'text-orange-400' : 'text-red-400'
                    }>🔋 {node.batteryLevel}%</span>
                  )}
                  {node.snr != null && <span>SNR {node.snr.toFixed(1)} dB</span>}
                  {node.position ? <span className="text-green-400">📍 GPS</span> : <span>No GPS</span>}
                  {node.temperature !== undefined && (
                    <span>{node.temperature.toFixed(1)}°C / {((node.temperature * 9 / 5) + 32).toFixed(0)}°F</span>
                  )}
                  {node.channelUtilization !== undefined && <span>Ch util {node.channelUtilization.toFixed(1)}%</span>}
                </div>
              </button>
              {!isRadio(node.nodeId) && typeof node.num === 'number' && (
                <button
                  onClick={() => messageNode(node)}
                  className="absolute right-1.5 bottom-1.5 w-11 h-11 flex items-center justify-center rounded-lg text-primary-300 active:bg-slate-700"
                  aria-label={`Send a direct message to ${node.longName}`}
                >
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
                  </svg>
                </button>
              )}
            </li>
          ))
        )}
      </ul>

      {/* Nodes Table (tablet/desktop) */}
      <div className="card overflow-hidden hidden md:block">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-slate-900/50 border-b border-slate-700">
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Type</th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase cursor-pointer hover:text-white"
                  onClick={() => handleSort('longName')}
                >
                  Name {sortField === 'longName' && (sortDirection === 'asc' ? '↑' : '↓')}
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Short / ID</th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase cursor-pointer hover:text-white"
                  onClick={() => handleSort('hwModel')}
                >
                  Hardware {sortField === 'hwModel' && (sortDirection === 'asc' ? '↑' : '↓')}
                </th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase cursor-pointer hover:text-white"
                  onClick={() => handleSort('position')}
                >
                  GPS {sortField === 'position' && (sortDirection === 'asc' ? '↑' : '↓')}
                </th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase cursor-pointer hover:text-white"
                  onClick={() => handleSort('batteryLevel')}
                >
                  Battery {sortField === 'batteryLevel' && (sortDirection === 'asc' ? '↑' : '↓')}
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Temperature</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Signal</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Telemetry</th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase cursor-pointer hover:text-white"
                  onClick={() => handleSort('lastHeard')}
                >
                  Last Heard {sortField === 'lastHeard' && (sortDirection === 'asc' ? '↑' : '↓')}
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Seen By</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-700/50">
              {filteredAndSortedNodes.length === 0 ? (
                <tr>
                  <td colSpan={12} className="px-4 py-12 text-center text-slate-400">
                    No nodes to display
                  </td>
                </tr>
              ) : (
                filteredAndSortedNodes.map((node) => {
                  const nodeIsRadio = isRadio(node.nodeId);

                  return (
                    <tr
                      key={node.nodeId}
                      className="hover:bg-slate-800/30 transition-colors cursor-pointer"
                      onClick={() => setSelectedNode(node)}
                    >
                      <td className="px-4 py-3">
                        {nodeIsRadio ? (
                          <span className="badge-primary">Radio</span>
                        ) : (
                          <span className="badge-success">Node</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm text-white font-medium">
                        {node.longName}
                      </td>
                      <td className="px-4 py-3 text-sm text-slate-300">
                        <div>{node.shortName}</div>
                        <div className="text-xs text-slate-500 font-mono">{node.nodeId}</div>
                      </td>
                      <td className="px-4 py-3 text-sm text-slate-300">
                        {node.hwModel}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {node.position ? (
                          <div className="text-green-400">
                            <div className="font-mono text-xs">
                              {node.position.latitude.toFixed(6)},
                            </div>
                            <div className="font-mono text-xs">
                              {node.position.longitude.toFixed(6)}
                            </div>
                            {node.position.altitude !== undefined && (
                              <div className="text-xs text-slate-500">
                                Alt: {node.position.altitude}m
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-500">-</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {node.batteryLevel !== undefined ? (
                          <div>
                            <div className={`font-medium ${
                              node.batteryLevel > 80 ? 'text-green-400' :
                              node.batteryLevel > 50 ? 'text-yellow-400' :
                              node.batteryLevel > 20 ? 'text-orange-400' : 'text-red-400'
                            }`}>
                              {node.batteryLevel}%
                            </div>
                            {node.voltage !== undefined && (
                              <div className="text-xs text-slate-500">
                                {node.voltage.toFixed(2)}V
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-500">-</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {node.temperature !== undefined ? (
                          <div className={`font-medium ${
                            node.temperature < 0 ? 'text-blue-400' :
                            node.temperature < 25 ? 'text-green-400' :
                            node.temperature < 35 ? 'text-yellow-400' :
                            node.temperature < 50 ? 'text-orange-400' : 'text-red-400'
                          }`}>
                            {node.temperature.toFixed(1)}°C / {((node.temperature * 9/5) + 32).toFixed(1)}°F
                          </div>
                        ) : (
                          <span className="text-slate-500">-</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm text-slate-300">
                        {node.snr !== undefined ? (
                          <div>
                            <div className={`font-medium ${
                              node.snr > 5 ? 'text-green-400' :
                              node.snr > 0 ? 'text-yellow-400' : 'text-red-400'
                            }`}>
                              {node.snr.toFixed(1)} dB
                            </div>
                          </div>
                        ) : (
                          <span className="text-slate-500">-</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm text-slate-300">
                        {node.channelUtilization !== undefined || node.airUtilTx !== undefined ? (
                          <div className="space-y-1">
                            {node.channelUtilization !== undefined && (
                              <div className="text-xs">
                                <span className="text-slate-400">Ch:</span>{' '}
                                <span className={`font-medium ${
                                  node.channelUtilization > 80 ? 'text-red-400' :
                                  node.channelUtilization > 50 ? 'text-yellow-400' : 'text-green-400'
                                }`}>
                                  {node.channelUtilization.toFixed(1)}%
                                </span>
                              </div>
                            )}
                            {node.airUtilTx !== undefined && (
                              <div className="text-xs">
                                <span className="text-slate-400">Air:</span>{' '}
                                <span className={`font-medium ${
                                  node.airUtilTx > 80 ? 'text-red-400' :
                                  node.airUtilTx > 50 ? 'text-yellow-400' : 'text-green-400'
                                }`}>
                                  {node.airUtilTx.toFixed(1)}%
                                </span>
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-500">-</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm text-slate-300">
                        <div>{formatTimeAgo(node.lastHeard)}</div>
                        <div className="text-xs text-slate-500" title={formatDateTime(node.lastHeard)}>
                          {formatDateTime(node.lastHeard)}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-sm text-slate-400 font-mono text-xs">
                        {node.fromRadio || '-'}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {!nodeIsRadio && typeof node.num === 'number' && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              messageNode(node);
                            }}
                            className="mr-3 text-primary-300 hover:text-primary-200 transition-colors text-sm"
                            title="Send a direct message"
                          >
                            💬
                          </button>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteNode(node.nodeId, node.longName);
                          }}
                          className="text-red-400 hover:text-red-300 transition-colors text-sm"
                          title="Delete node from database"
                        >
                          🗑️
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Results summary */}
      <div className="text-sm text-slate-400 text-center">
        Showing {filteredAndSortedNodes.length} of {nodes.length} total nodes
      </div>

      {/* Node Detail Modal */}
      {selectedNode && (
        <NodeDetailModal
          node={selectedNode}
          onClose={() => setSelectedNode(null)}
        />
      )}
    </div>
  );
}

export default NodeList;
