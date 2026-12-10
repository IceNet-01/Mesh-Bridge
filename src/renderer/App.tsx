import { useState, useEffect, useCallback, useRef } from 'react';
import { useStore } from './store/useStore';
import './utils/clearStorage'; // Load storage utilities in dev mode
import { RadioIcon } from './components/icons';
import { StatusBadge } from './components/ui/StatusBadge';
import { NavButton } from './components/navigation/NavButton';
import { getNavigationConfig } from './components/navigation/config';
import { Tab } from './components/navigation/types';
import { TAB_ROUTES } from './components/navigation/tabRoutes';
import { MobileHeader, BottomTabBar, MoreSheet } from './components/navigation/MobileNav';
import { ViewLoader } from './components/ViewLoader';

// The open view is kept in the URL hash (#/messages), so a reload, the back button or a
// home-screen bookmark returns to the same view
function tabFromHash(): Tab {
  const id = window.location.hash.replace(/^#\/?/, '');
  return (id && id in TAB_ROUTES ? id : 'dashboard') as Tab;
}

function App() {
  const [activeTab, setActiveTabState] = useState<Tab>(tabFromHash);
  const [moreOpen, setMoreOpen] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const setActiveTab = useCallback((tab: Tab) => {
    setMoreOpen(false);
    setActiveTabState(tab);
    if (tabFromHash() !== tab) window.location.hash = `/${tab}`;
    scrollRef.current?.scrollTo({ top: 0 });
  }, []);

  useEffect(() => {
    const onHash = () => {
      setMoreOpen(false);
      setActiveTabState(tabFromHash());
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Zustand store
  const radios = useStore(state => state.radios);
  const statistics = useStore(state => state.statistics);
  const logs = useStore(state => state.logs);
  const consoleLines = useStore(state => state.consoleLines);
  const messages = useStore(state => state.messages);
  const nodes = useStore(state => state.nodes);
  const bridgeConfig = useStore(state => state.bridgeConfig);
  const bridgeConnected = useStore(state => state.bridgeConnected);
  const autoScanEnabled = useStore(state => state.autoScanEnabled);
  const lastScan = useStore(state => state.lastScan);
  const initialize = useStore(state => state.initialize);
  const connectToBridge = useStore(state => state.connectToBridge);
  const ensureBridgeConnection = useStore(state => state.ensureBridgeConnection);
  const disconnectRadio = useStore(state => state.disconnectRadio);
  const rebootRadio = useStore(state => state.rebootRadio);
  const syncRadioTime = useStore(state => state.syncRadioTime);
  const getChannel = useStore(state => state.getChannel);
  const setChannel = useStore(state => state.setChannel);
  const getRadioConfig = useStore(state => state.getRadioConfig);
  const setRadioConfig = useStore(state => state.setRadioConfig);
  const sendMessage = useStore(state => state.sendMessage);
  const updateBridgeConfig = useStore(state => state.updateBridgeConfig);
  const clearLogs = useStore(state => state.clearLogs);

  useEffect(() => {
    initialize();

    // Auto-connect to bridge server. No alert() on failure: on a phone that blocked the
    // whole app every time it opened before the VPN was up. A banner shows instead, and
    // the connection keeps retrying on its own.
    connectToBridge().then(result => {
      if (!result.success) {
        console.error('Failed to connect to bridge:', result.error);
        setConnectError(result.error || 'Failed to connect to bridge server');
        ensureBridgeConnection();
      }
    });
  }, [initialize, connectToBridge, ensureBridgeConnection]);

  useEffect(() => {
    if (bridgeConnected) setConnectError(null);
  }, [bridgeConnected]);

  // Phones close the WebSockets of background pages: reconnect when the app comes back
  useEffect(() => {
    const onResume = () => {
      if (document.visibilityState === 'visible') ensureBridgeConnection();
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('online', onResume);
    window.addEventListener('pageshow', onResume);
    return () => {
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('online', onResume);
      window.removeEventListener('pageshow', onResume);
    };
  }, [ensureBridgeConnection]);

  const getTimeSinceLastScan = () => {
    if (!lastScan) return 'Never';
    const seconds = Math.floor((Date.now() - lastScan.getTime()) / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    return `${minutes}m ago`;
  };

  // Get navigation configuration
  const navGroups = getNavigationConfig(nodes, radios, messages, logs);

  // Get current tab route
  const currentRoute = TAB_ROUTES[activeTab];
  const TabComponent = currentRoute.component;
  const isFullHeight = currentRoute.fullHeight;

  // Get props for current tab
  const getTabProps = () => {
    switch (activeTab) {
      case 'dashboard':
        return { radios, statistics, messages };
      case 'devices':
        return { radios, onDisconnect: disconnectRadio, onReboot: rebootRadio, onSyncTime: syncRadioTime, onGetChannel: getChannel, onSetChannel: setChannel, onGetConfig: getRadioConfig, onSetConfig: setRadioConfig };
      case 'nodes':
        return { nodes, radios };
      case 'messages':
        return { messages, radios };
      case 'mailbox':
        return { nodes, radios };
      case 'map':
      case 'tactical':
        return { nodes, radios };
      case 'siteplanner':
        return {};
      case 'networkhealth':
        return { nodes, radios, messages };
      case 'topology':
        return { nodes, radios };
      case 'emergency':
        return { nodes, radios, messages, onSendMessage: sendMessage };
      case 'configuration':
        return { config: bridgeConfig, radios, onUpdate: updateBridgeConfig };
      case 'integrations':
        return {};
      case 'system':
        return { logs, consoleLines, onClear: clearLogs };
      default:
        return {};
    }
  };

  return (
    <div className="flex h-screen h-[100dvh] bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950">
      {/* Sidebar (desktop, lg and up; phones and tablets use MobileNav) */}
      <div className="hidden lg:flex w-64 flex-shrink-0 bg-slate-900/50 backdrop-blur-sm border-r border-slate-800 flex-col">
        {/* Header */}
        <div className="p-6 border-b border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-gradient-to-br from-primary-500 to-primary-700 rounded-lg flex items-center justify-center">
              <RadioIcon className="w-6 h-6 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-white">Mesh Bridge</h1>
              <p className="text-xs text-slate-400">Relay Station</p>
            </div>
          </div>
        </div>

        {/* Navigation */}
        <nav className="flex-1 p-4 space-y-4 overflow-y-auto">
          {navGroups.map((group, idx) => (
            <div key={idx}>
              <div className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2 px-4">
                {group.label}
              </div>
              <div className="space-y-1">
                {group.items.map(item => (
                  <NavButton
                    key={item.id}
                    icon={item.icon}
                    label={item.label}
                    active={activeTab === item.id}
                    badge={item.badge ? item.badge() : undefined}
                    badgeColor={item.badgeColor}
                    onClick={() => setActiveTab(item.id)}
                  />
                ))}
              </div>
            </div>
          ))}
        </nav>

        {/* Footer Status */}
        <div className="p-4 border-t border-slate-800 space-y-3">
          {/* Bridge Connection Status */}
          <div className="px-3 py-2 rounded-lg bg-slate-800/50">
            <StatusBadge
              status={bridgeConnected ? 'active' : 'error'}
              label={bridgeConnected ? 'Bridge Connected' : 'Bridge Disconnected'}
              pulse={bridgeConnected}
            />
          </div>

          {/* Auto-Scan Status */}
          {bridgeConnected && (
            <div className="px-3 py-2 rounded-lg bg-blue-500/10 border border-blue-500/30">
              <div className="flex items-center gap-2 mb-1">
                {autoScanEnabled ? (
                  <svg className="w-3 h-3 text-blue-400 animate-spin" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                ) : (
                  <svg className="w-3 h-3 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                )}
                <span className="text-xs font-medium text-blue-300">
                  {autoScanEnabled ? 'Auto-connect (server)' : 'Auto-connect off'}
                </span>
              </div>
              <p className="text-xs text-slate-500">
                {autoScanEnabled ? `Last scan: ${getTimeSinceLastScan()}` : 'Connect radios from Devices'}
              </p>
            </div>
          )}

          {/* Version and Copyright Footer */}
          <div className="px-3 py-2 text-center border-t border-slate-800/50">
            <p className="text-[10px] text-slate-500 leading-relaxed">
              <span className="font-semibold text-slate-400">Meshtastic-Only Version</span>
              <br />
              Alpha 25.11
              <br />
              © 2024 Northern Plains IT, LLC
              <br />
              and OnyxVZ, LLC (IceNet-01)
            </p>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        <MobileHeader navGroups={navGroups} activeTab={activeTab} bridgeConnected={bridgeConnected} />

        {connectError && !bridgeConnected && (
          <div className="flex-shrink-0 flex items-center gap-3 px-4 py-1 bg-red-500/10 border-b border-red-500/30 text-sm text-red-300">
            <span className="flex-1 min-w-0">Can't reach the bridge server. Retrying…</span>
            <button className="min-h-[44px] px-3 text-red-200 underline" onClick={() => ensureBridgeConnection()}>
              Retry now
            </button>
          </div>
        )}

        <div ref={scrollRef} className="flex-1 overflow-auto overscroll-contain">
          {isFullHeight ? (
            <div className="h-full">
              <ViewLoader viewKey={activeTab}>
                <TabComponent {...getTabProps()} />
              </ViewLoader>
            </div>
          ) : (
            <div className="px-safe">
              <div className="p-3 sm:p-4 lg:p-6">
                <ViewLoader viewKey={activeTab}>
                  <TabComponent {...getTabProps()} />
                </ViewLoader>
              </div>
            </div>
          )}
        </div>

        {/* Views can portal a bar here that stays above the bottom tabs (the message composer) */}
        <div id="mobile-footer" className="flex-shrink-0 md:hidden px-safe" />

        <BottomTabBar
          navGroups={navGroups}
          activeTab={activeTab}
          moreOpen={moreOpen}
          onSelect={setActiveTab}
          onMore={() => setMoreOpen(open => !open)}
        />
      </div>

      <MoreSheet
        open={moreOpen}
        navGroups={navGroups}
        activeTab={activeTab}
        bridgeConnected={bridgeConnected}
        onSelect={setActiveTab}
        onClose={() => setMoreOpen(false)}
      />
    </div>
  );
}

export default App;
