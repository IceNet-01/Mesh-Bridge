import { ComponentType, lazy, LazyExoticComponent } from 'react';
import { Tab } from './types';
import Dashboard from '../Dashboard';

// Every view except the dashboard loads on first use, so the first load over a phone
// connection doesn't carry the map (leaflet) and chart (recharts) libraries.
const DeviceManager = lazy(() => import('../DeviceManager'));
const NodeList = lazy(() => import('../NodeList'));
const MessageMonitor = lazy(() => import('../MessageMonitor'));
const MailboxView = lazy(() => import('../MailboxView'));
const MapView = lazy(() => import('../MapView').then(m => ({ default: m.MapView })));
const TacticalView = lazy(() => import('../TacticalView'));
const SitePlanner = lazy(() => import('../SitePlanner'));
const NetworkHealth = lazy(() => import('../NetworkHealth'));
const TopologyView = lazy(() => import('../TopologyView'));
const EmergencyAndWeather = lazy(() => import('../EmergencyAndWeather'));
const BridgeConfigurationConsolidated = lazy(() => import('../BridgeConfigurationConsolidated'));
const Integrations = lazy(() => import('../Integrations'));
const SystemSettings = lazy(() => import('../SystemSettings'));

interface TabRoute {
  component: ComponentType<any> | LazyExoticComponent<ComponentType<any>>;
  fullHeight?: boolean;
}

export const TAB_ROUTES: Record<Tab, TabRoute> = {
  dashboard: {
    component: Dashboard,
  },
  devices: {
    component: DeviceManager,
  },
  nodes: {
    component: NodeList,
  },
  messages: {
    component: MessageMonitor,
  },
  mailbox: {
    component: MailboxView,
  },
  map: {
    component: MapView,
    fullHeight: true,
  },
  tactical: {
    component: TacticalView,
    fullHeight: true,
  },
  siteplanner: {
    component: SitePlanner,
  },
  networkhealth: {
    component: NetworkHealth,
  },
  topology: {
    component: TopologyView,
  },
  emergency: {
    component: EmergencyAndWeather,
  },
  configuration: {
    component: BridgeConfigurationConsolidated,
  },
  integrations: {
    component: Integrations,
  },
  system: {
    component: SystemSettings,
  },
};
