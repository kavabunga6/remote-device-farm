import type { DeviceSession, User } from './api';
import { hasCapability, type Capability } from './devices';
import { can } from './permissions';
import { t } from './i18n';

const definitions = [
  { id: 'console', labelId: 'ui.a58f47dbc474', permission: 'sessions.console', capability: 'shell' },
  { id: 'logs', labelId: 'ui.1ebab145dea4', permission: 'sessions.logcat', capability: 'logs' },
  { id: 'info', labelId: 'ui.bd38d43cf415', permission: 'sessions.view', capability: 'device-info' },
  { id: 'env', labelId: 'ui.d606a9df2b84', permission: 'sessions.env', capability: 'env' },
  { id: 'apps', labelId: 'ui.39c4b42c8d11', permission: 'sessions.files', capability: 'install' },
  { id: 'traffic', labelId: 'networkInspector.title', permission: 'sessions.console', capability: 'network' },
  { id: 'webviews', labelId: 'webviews.title', permission: 'sessions.console', capability: 'shell' },
  { id: 'performance', labelId: 'performance.title', permission: 'sessions.console', capability: 'shell' },
] as const satisfies readonly { id: string; labelId: Parameters<typeof t>[0]; permission: string; capability: Capability }[];

export const androidToolIds = definitions.map(tool => tool.id);
export type AndroidToolId = typeof definitions[number]['id'];

export function androidToolTabs(session: DeviceSession | null, sessionId: string, user: User, shared: boolean) {
  if (!session || session.id !== sessionId || shared) return [];
  return definitions.filter(tool => {
    if (!can(user, tool.permission) || !hasCapability(session, tool.capability)) return false;
    switch (tool.id) {
      case 'performance': return !session.deviceKind || session.deviceKind === 'emulator';
      case 'traffic': return !session.launchOptions?.proxyOnly && can(user, 'sessions.env') && session.deviceKind !== 'usb-android';
      default: return true;
    }
  }).map(({ id, labelId }) => ({ id, label: t(labelId) }));
}
