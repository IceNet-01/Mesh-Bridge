import { useEffect } from 'react';
import { ICONS, IconName, RadioIcon, MoreIcon, CloseIcon } from '../icons';
import { NavGroup, Tab } from './types';

/**
 * Phone / tablet navigation (below the lg breakpoint): a compact top bar, a bottom tab bar
 * with the most used views, and a "More" sheet holding every view. The desktop sidebar in
 * App.tsx is unchanged and only shows from lg up.
 */

// Views that get their own button in the bottom bar; everything else lives under "More"
export const PRIMARY_TABS: { id: Tab; icon: IconName; label: string }[] = [
  { id: 'dashboard', icon: 'chart', label: 'Home' },
  { id: 'messages', icon: 'messages', label: 'Messages' },
  { id: 'nodes', icon: 'nodes', label: 'Nodes' },
  { id: 'map', icon: 'map', label: 'Map' },
];

function findLabel(navGroups: NavGroup[], tab: Tab): string {
  for (const group of navGroups) {
    const item = group.items.find(i => i.id === tab);
    if (item) return item.label;
  }
  return 'Mesh Bridge';
}

function findBadge(navGroups: NavGroup[], tab: Tab): number | undefined {
  for (const group of navGroups) {
    const item = group.items.find(i => i.id === tab);
    if (item?.badge) return item.badge();
  }
  return undefined;
}

interface MobileHeaderProps {
  navGroups: NavGroup[];
  activeTab: Tab;
  bridgeConnected: boolean;
}

export function MobileHeader({ navGroups, activeTab, bridgeConnected }: MobileHeaderProps) {
  return (
    <header className="lg:hidden flex-shrink-0 bg-slate-900/90 backdrop-blur border-b border-slate-800 pt-safe px-safe">
      <div className="h-12 flex items-center gap-3 px-4">
        <div className="w-8 h-8 bg-gradient-to-br from-primary-500 to-primary-700 rounded-lg flex items-center justify-center flex-shrink-0">
          <RadioIcon className="w-5 h-5 text-white" />
        </div>
        <h1 className="flex-1 min-w-0 truncate text-base font-semibold text-white">
          {findLabel(navGroups, activeTab)}
        </h1>
        <div
          className="flex items-center gap-1.5 text-xs font-medium"
          role="status"
          aria-label={bridgeConnected ? 'Bridge connected' : 'Bridge disconnected'}
        >
          <span className={`w-2.5 h-2.5 rounded-full ${bridgeConnected ? 'bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.6)]' : 'bg-red-500 animate-pulse'}`} />
          <span className={bridgeConnected ? 'text-green-400' : 'text-red-400'}>
            {bridgeConnected ? 'Live' : 'Offline'}
          </span>
        </div>
      </div>
    </header>
  );
}

interface BottomTabBarProps {
  navGroups: NavGroup[];
  activeTab: Tab;
  moreOpen: boolean;
  onSelect: (tab: Tab) => void;
  onMore: () => void;
}

export function BottomTabBar({ navGroups, activeTab, moreOpen, onSelect, onMore }: BottomTabBarProps) {
  const activeIsPrimary = PRIMARY_TABS.some(t => t.id === activeTab);
  const errorBadge = findBadge(navGroups, 'system');

  const buttonClass = (active: boolean) =>
    `relative flex-1 flex flex-col items-center justify-center gap-0.5 min-h-[56px] text-[11px] font-medium transition-colors ${
      active ? 'text-primary-400' : 'text-slate-400 active:text-white'
    }`;

  return (
    <nav
      className="lg:hidden flex-shrink-0 bg-slate-900/95 backdrop-blur border-t border-slate-800 pb-safe px-safe"
      aria-label="Main"
    >
      <div className="flex">
        {PRIMARY_TABS.map(tab => {
          const Icon = ICONS[tab.icon];
          const active = activeTab === tab.id && !moreOpen;
          const badge = tab.id === 'messages' ? undefined : findBadge(navGroups, tab.id);
          return (
            <button
              key={tab.id}
              onClick={() => onSelect(tab.id)}
              className={buttonClass(active)}
              aria-current={active ? 'page' : undefined}
            >
              <span className="relative">
                <Icon className="w-6 h-6" />
                {badge !== undefined && badge > 0 && (
                  <span className="absolute -top-1.5 -right-3 min-w-[18px] h-[18px] px-1 rounded-full bg-primary-500 text-white text-[10px] font-bold leading-[18px] text-center">
                    {badge > 99 ? '99+' : badge}
                  </span>
                )}
              </span>
              {tab.label}
            </button>
          );
        })}
        <button
          onClick={onMore}
          className={buttonClass(moreOpen || !activeIsPrimary)}
          aria-expanded={moreOpen}
          aria-haspopup="dialog"
        >
          <span className="relative">
            <MoreIcon className="w-6 h-6" />
            {errorBadge !== undefined && errorBadge > 0 && (
              <span className="absolute -top-1 -right-1.5 w-2.5 h-2.5 rounded-full bg-red-500" />
            )}
          </span>
          More
        </button>
      </div>
    </nav>
  );
}

interface MoreSheetProps {
  open: boolean;
  navGroups: NavGroup[];
  activeTab: Tab;
  bridgeConnected: boolean;
  onSelect: (tab: Tab) => void;
  onClose: () => void;
}

export function MoreSheet({ open, navGroups, activeTab, bridgeConnected, onSelect, onClose }: MoreSheetProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="lg:hidden fixed inset-0 z-[1100]" role="dialog" aria-modal="true" aria-label="All views">
      <button className="absolute inset-0 bg-black/60 w-full h-full cursor-default" aria-label="Close menu" onClick={onClose} />
      <div className="absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto overscroll-contain rounded-t-2xl bg-slate-900 border-t border-slate-700 shadow-2xl pb-safe px-safe">
        <div className="sticky top-0 bg-slate-900 flex items-center justify-between px-4 pt-3 pb-2 border-b border-slate-800">
          <div className="flex items-center gap-2 text-sm">
            <span className={`w-2.5 h-2.5 rounded-full ${bridgeConnected ? 'bg-green-500' : 'bg-red-500'}`} />
            <span className="text-slate-300">{bridgeConnected ? 'Bridge connected' : 'Bridge disconnected'}</span>
          </div>
          <button onClick={onClose} className="w-11 h-11 -mr-2 flex items-center justify-center text-slate-400 active:text-white" aria-label="Close menu">
            <CloseIcon className="w-6 h-6" />
          </button>
        </div>

        <div className="p-4 space-y-5">
          {navGroups.map(group => (
            <div key={group.label}>
              <div className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2 px-1">{group.label}</div>
              <div className="grid grid-cols-3 gap-2">
                {group.items.map(item => {
                  const Icon = ICONS[item.icon];
                  const active = item.id === activeTab;
                  const badge = item.badge ? item.badge() : undefined;
                  return (
                    <button
                      key={item.id}
                      onClick={() => onSelect(item.id)}
                      className={`relative flex flex-col items-center justify-center gap-1.5 min-h-[76px] px-1 py-2 rounded-xl text-xs font-medium text-center leading-tight transition-colors ${
                        active ? 'bg-primary-600 text-white' : 'bg-slate-800/70 text-slate-300 active:bg-slate-700'
                      }`}
                    >
                      <Icon className="w-6 h-6" />
                      <span>{item.label}</span>
                      {badge !== undefined && badge > 0 && (
                        <span className={`absolute top-1.5 right-1.5 min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold leading-[18px] text-white ${
                          item.badgeColor === 'red' ? 'bg-red-500' : 'bg-primary-500'
                        }`}>
                          {badge > 99 ? '99+' : badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          <p className="text-[10px] text-slate-500 text-center leading-relaxed pt-2">
            Meshtastic-Only Version · Alpha 25.11
            <br />© 2024 Northern Plains IT, LLC and OnyxVZ, LLC (IceNet-01)
          </p>
        </div>
      </div>
    </div>
  );
}
