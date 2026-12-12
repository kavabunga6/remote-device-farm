import type { DeviceSession, User } from './api';
import { hasCapability, type Capability } from './devices';
import { can } from './permissions';
import { t } from './i18n';

const definitions = [
  { id: 'console', labelKey: 'ui.a58f47dbc474', permission: 'sessions.console', capability: 'shell' },
  { id: 'logs', labelKey: 'ui.1ebab145dea4', permission: 'sessions.logcat', capability: 'logs' },
  { id: 'info', labelKey: 'ui.bd38d43cf415', permission: 'sessions.view', capability: 'device-info' },
  { id: 'env', labelKey: 'ui.d606a9df2b84', permission: 'sessions.env', capability: 'env' },
  { id: 'apps', labelKey: 'ui.39c4b42c8d11', permission: 'sessions.files', capability: 'install' },
  { id: 'traffic', labelKey: 'networkInspector.title', permission: 'sessions.console', capability: 'network' },
  { id: 'webviews', labelKey: 'webviews.title', permission: 'sessions.console', capability: 'shell' },
  { id: 'performance', labelKey: 'performance.title', permission: 'sessions.console', capability: 'shell' },
  { id: 'artifacts', labelKey: 'artifacts.title', permission: 'sessions.view' },
] as const satisfies readonly { id: string; labelKey: Parameters<typeof t>[0]; permission: string; capability?: Capability }[];

export const androidToolIds = definitions.map(tool => tool.id);
export type AndroidToolId = typeof definitions[number]['id'];

export function androidToolTabs(session: DeviceSession | null, sessionId: string, user: User, shared: boolean) {
  if (!session || session.id !== sessionId || shared) return [];
  return definitions.filter(tool => {
    if (!can(user, tool.permission) || ('capability' in tool && !hasCapability(session, tool.capability))) return false;
    switch (tool.id) {
      case 'artifacts': return session.ownerId === user.id || can(user, 'sessions.manageAll');
      case 'performance': return !session.deviceKind || session.deviceKind === 'emulator';
      case 'traffic': return can(user, 'sessions.env') && session.deviceKind !== 'usb-android';
      default: return true;
    }
  }).map(({ id, labelKey }) => ({ id, label: t(labelKey) }));
}
