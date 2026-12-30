import type { ProxyStatus } from '../android-proxy';
import { NETWORK_PRESETS } from '../env-api';
import { t } from '../i18n';
import type { ProxyState } from '../SessionProxyStatus';
import type { EnvironmentBadge } from './EnvironmentSection';

type Route =
  | { kind: 'device'; enabled?: boolean }
  | { kind: 'session'; state?: ProxyState }
  | { kind: 'confirmed'; status?: ProxyStatus };

function proxyBadge(route: Route): EnvironmentBadge | undefined {
  if (route.kind === 'device') return route.enabled ? { label: t('ui.101dbc6ce5fb') } : undefined;
  if (route.kind === 'confirmed' && route.status?.configured) {
    return { label: t('androidProxy.configured', { protocol: route.status.protocol.toUpperCase() }) };
  }
  if (route.kind === 'session' && route.state === 'enabled') return { label: t('ui.cc4ab66b2806') };
  const offline = route.kind === 'session' ? route.state === 'disabled' : route.status?.configured === false;
  return { label: t(offline ? 'androidProxy.offline' : 'ui.fc3f0155261c'), tone: 'neutral' };
}

export function networkBadges(network: string | null, route: Route): EnvironmentBadge[] {
  const proxy = proxyBadge(route);
  const badges = proxy ? [proxy] : [];
  if (network && !(network === 'full' && proxy?.tone === 'neutral')) {
    const label = NETWORK_PRESETS.find(p => p.id === network)?.label ?? t('ui.c89c773e603d');
    badges.push({ label, tone: proxy ? 'connection' : undefined, title: t('environment.networkConditions') });
  }
  return badges;
}
