import { t } from './i18n';
import { lazy, Suspense } from 'react';
import type { DeviceSession, Host, Profile } from './api';
import { adminSections, type AdminSection } from './admin-navigation';
import { FeatureBoundary } from './FeatureBoundary';

const AdminSessions = lazy(() => import('./AdminSessions').then(module => ({ default: module.AdminSessions })));
const NodeManagement = lazy(() => import('./NodeManagement').then(module => ({ default: module.NodeManagement })));
const DeviceInventory = lazy(() => import('./DeviceInventory').then(module => ({ default: module.DeviceInventory })));
const AdminTools = lazy(() => import('./AdminTools').then(module => ({ default: module.AdminTools })));
const ImageManagement = lazy(() => import('./ImageManagement').then(module => ({ default: module.ImageManagement })));
const RoleManagement = lazy(() => import('./RoleManagement').then(module => ({ default: module.RoleManagement })));
const ServerSettings = lazy(() => import('./ServerSettings').then(module => ({ default: module.ServerSettings })));
const AdminOps = lazy(() => import('./AdminOps').then(module => ({ default: module.AdminOps })));
const AdminJournal = lazy(() => import('./AdminJournal').then(module => ({ default: module.AdminJournal })));

type Props = {
  enabledPlatforms: import('./generated/device-contract').DevicePlatform[];
  section: AdminSection;
  hosts: Host[];
  profiles: Profile[];
  sessions: DeviceSession[];
  allowLocalUsers: boolean;
  onRefresh: () => void | Promise<void>;
  onOpen: (id: string) => void;
  onKill: (id: string) => void;
};

export function AdminWorkspace(props: Props) {
  const { section } = props;
  const loading = <p role="status">{t('ui.22a5d9112486')}</p>;
  return <div className="admin-workspace">
    <section className="admin-section-panel" id={'admin-panel-' + section} aria-label={adminSections.find(item => item.id === section)?.label}>
      <FeatureBoundary key={section}>
        {section === 'sessions' && <Suspense fallback={loading}><AdminSessions {...props} /></Suspense>}
        {section === 'nodes' && <Suspense fallback={loading}><NodeManagement hosts={props.hosts} profiles={props.profiles} onRefresh={props.onRefresh} /><DeviceInventory hosts={props.hosts} onRefresh={props.onRefresh} /></Suspense>}
        {(section === 'profiles' || section === 'users') && <Suspense fallback={loading}><AdminTools key={section} section={section} profiles={props.profiles} allowLocalUsers={props.allowLocalUsers} onRefresh={props.onRefresh} /></Suspense>}
        {section === 'images' && <Suspense fallback={loading}><ImageManagement hosts={props.hosts} onChanged={props.onRefresh}/></Suspense>}
        {section === 'roles' && <Suspense fallback={loading}><RoleManagement onChanged={props.onRefresh} /></Suspense>}
        {section === 'settings' && <Suspense fallback={loading}><ServerSettings enabledPlatforms={props.enabledPlatforms} onChanged={props.onRefresh} /></Suspense>}
        {section === 'ops' && <Suspense fallback={loading}><AdminOps /></Suspense>}
        {section === 'journal' && <Suspense fallback={loading}><AdminJournal hosts={props.hosts} sessions={props.sessions} /></Suspense>}
      </FeatureBoundary>
    </section>
  </div>;
}
