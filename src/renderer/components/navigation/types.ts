import { IconName } from '../icons';

export type Tab =
  | 'dashboard'
  | 'devices'
  | 'nodes'
  | 'messages'
  | 'mailbox'
  | 'map'
  | 'tactical'
  | 'siteplanner'
  | 'networkhealth'
  | 'topology'
  | 'emergency'
  | 'configuration'
  | 'integrations'
  | 'system';

export interface NavItem {
  id: Tab;
  icon: IconName;
  label: string;
  badge?: () => number;
  badgeColor?: 'blue' | 'red';
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}
