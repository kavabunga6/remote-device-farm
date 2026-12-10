import { adminSectionFromHash, adminSectionInfo, type AdminSection } from './admin-navigation';
import { t } from './i18n';

export type Page = 'overview' | 'hosts' | 'admin' | 'tokens' | 'account';
export type Route = { page: Exclude<Page, 'admin'> } | { page: 'admin'; section: AdminSection } | { page: 'session'; id: string } | { page: 'shared'; token: string };

export function routeFromHash(): Route {
  const hash = window.location.hash.replace(/^#\/?/, '');
  if (hash.startsWith('session/')) {
    try {
      const id = decodeURIComponent(hash.slice(8));
      if (id) return { page: 'session', id };
    } catch { /* Invalid links return to the overview. */ }
  }
  if (hash.startsWith('shared/')) {
    const token = hash.slice(7);
    if (/^[A-Za-z0-9_-]{20,120}$/.test(token)) return { page: 'shared', token };
  }
  if (hash === 'admin' || hash.startsWith('admin/')) return { page: 'admin', section: adminSectionFromHash(window.location.hash) };
  if (hash.startsWith('account/')) return { page: 'account' };
  if (hash === 'hosts' || hash === 'tokens' || hash === 'account') return { page: hash };
  return { page: 'overview' };
}

export function navigate(route: Route) {
  window.location.hash = route.page === 'shared' ? '/overview' : route.page === 'session' ? `/session/${encodeURIComponent(route.id)}` : route.page === 'admin' ? `/admin/${route.section}` : `/${route.page}`;
}

export function routeTitle(route: Route): string {
  switch (route.page) {
    case 'admin': return adminSectionInfo[route.section].title;
    case 'overview': return t('ui.6b8377e0a6fa');
    case 'hosts': return t('ui.8e4cb48e8703');
    case 'tokens': return t('ui.daaf8ccbab69');
    case 'account': return t('ui.32fe3de56050');
    case 'session': return t('ui.f7aa03484689');
    case 'shared': return t('ui.c61ec5a31b0d');
  }
}
