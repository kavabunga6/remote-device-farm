import { useMemo, useState } from 'react';
import type { DataAction, DeviceSession, Host, Profile, User } from './api';
import type { Page } from './app-routes';
import { TranslatedText } from './TranslatedText';
import { getLanguage, localizeText, t } from './i18n';
import { can } from './permissions';
import { Icon } from './icons';
import { SessionCard } from './SessionCard';
import { SavedSessionCard, useSavedSessions } from './SavedSessions';
import { AdminWorkspace } from './AdminWorkspace';
import { adminSectionInfo, type AdminSection } from './admin-navigation';
import { QueueWidget } from './QueueWidget';
import { SharedWithMe } from './SharedWithMe';
import { rememberLaunch } from './launch-preferences';
import { availableSlots, emulatorAvailable } from './host-availability';
import { HostCard } from './HostCard';
import { rentableDevices } from './devices';
import { canChooseData, SessionConfirmDialog } from './SessionConfirmDialog';

function EmptyState({ icon, title, detail }: { icon: 'phone' | 'server'; title: string; detail: string }) {
  return <div className="empty-state"><div className="empty-icon"><Icon name={icon} size={27} /></div><h3>{title}</h3><p>{detail}</p></div>;
}

interface DashboardProps {
  user: User;
  sessionLimitValue: number;
  hosts: Host[];
  profiles: Profile[];
  adminProfiles: Profile[];
  sessions: DeviceSession[];
  page: Page;
  adminSection?: AdminSection;
  loading: boolean;
  error: string;
  allowLocalUsers: boolean;
  onRefresh: () => void;
  onCreate: () => void;
  onRent: () => void;
  onOpen: (id: string) => void;
  onRelease: (id: string) => void;
  onKill: (id: string) => void;
  onReleaseAll: (sessions: DeviceSession[], action?: DataAction) => Promise<boolean>;
}

export function Dashboard({
  user, sessionLimitValue, hosts, profiles, adminProfiles, sessions, page, adminSection = 'sessions',
  loading, error, allowLocalUsers, onRefresh, onCreate, onRent, onOpen, onRelease, onKill, onReleaseAll,
}: DashboardProps) {
  const canViewDiagnostics = can(user, 'logs.view');
  const shownHosts = can(user, 'nodes.view') ? hosts : hosts.filter(host => host.status === 'online' && !host.disabled);
  const [bulkTargets, setBulkTargets] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState('');
  const hostMap = useMemo(() => new Map(hosts.map(host => [host.id, host])), [hosts, getLanguage()]);
  const profileMap = useMemo(() => new Map(profiles.map(profile => [profile.id, profile])), [profiles, getLanguage()]);
  const owned = sessions.filter(session => session.ownerId === user.id || !session.ownerId);
  const saved = useSavedSessions(page === 'overview' && can(user, 'sessions.view') ? user.id : null, owned);
  const mine = saved.live;
  const hasSessions = mine.length > 0 || saved.items.length > 0;
  const releasable = mine.filter(session => session.status !== 'stopped' && session.status !== 'stopping');
  // Keep the original set fixed while inventory updates. A later launch must never
  // be included in an already open confirmation or in a retry.
  const targets = releasable.filter(session => bulkTargets.has(session.id));
  const savable = targets.filter(session => canChooseData(session, user.id)).length;
  const releaseAll = async (action?: DataAction) => {
    if (bulkBusy || !targets.length || (savable > 0 && !action)) return;
    setBulkBusy(true);
    setBulkError('');
    try {
      if (await onReleaseAll(targets, action)) setBulkTargets(new Set());
      else setBulkError(t('sessions.bulkReleaseFailed'));
    } finally { setBulkBusy(false); }
  };
  const sessionLimit = user.role === 'admin' ? 0 : sessionLimitValue;
  const limitReached = sessionLimit > 0 && mine.filter(session => session.ownerId === user.id).length >= sessionLimit;
  const active = mine.filter(session => session.status === 'running' || session.status === 'starting').length;
  const freeSlots = hosts.reduce((sum, host) => sum + availableSlots(host), 0);
  const noSlots = !loading && !error && freeSlots === 0;
  const unavailable = !hosts.some(host => emulatorAvailable(host) && host.maxSessions > 0);
  const createDisabled = loading || Boolean(error) || limitReached || unavailable;
  const createDisabledReason = loading ? t('ui.272592acf39c') : error ? t('ui.931ba9cd6604') : limitReached ? t('ui.d3fde0b38635', { p0: sessionLimit }) : unavailable ? t('api.provider_unavailable') : undefined;
  return <>
    <div className="page-heading">
      <div>
        <div className="breadcrumbs">
          {t('ui.3ef4a346c6df')}<span>/</span> {page === 'overview' ? t('ui.6b8377e0a6fa') : page === 'hosts' ? t('ui.f3a46c2f2b5c') : <>{t('ui.fe82037c693a')}<span>/</span> {adminSectionInfo[adminSection].title}</>}
        </div>
        <div className="page-title-row">
          <h1>
        {page === 'overview' ? t('ui.6b8377e0a6fa') : page === 'hosts' ? t('ui.8e4cb48e8703') : adminSectionInfo[adminSection].title}</h1>
        </div>
        <p>
        {page === 'overview' ? t('ui.1169c0c2f63f') : page === 'hosts' ? t('ui.feefbed8bd52') : adminSectionInfo[adminSection].description}</p>
      </div>
      <div className="heading-actions" id="page-heading-actions">
        {page === 'overview' && can(user, 'sessions.create') &&
          <button className="button primary" onClick={onCreate} disabled={createDisabled} title={createDisabledReason}
            aria-describedby={!unavailable && noSlots ? "slots-unavailable" : undefined}>
            <Icon name="plus" size={19} />{t('ui.f7556fd66224')}
          </button>}
        {page === 'overview' && can(user, 'sessions.create') && rentableDevices(hosts).length > 0 &&
          <button className="button primary" onClick={onRent} disabled={loading || Boolean(error) || limitReached}>
            <Icon name="phone" size={19} />{t('ui.2ae7dc61e871')}
          </button>}
      </div>
    </div>
    {error && <div className="banner-error" role="alert"><Icon name="alert" size={18} /><span>{localizeText(error)}</span><button onClick={onRefresh}>{t('ui.5189135a6110')}</button></div>}
    {page === 'overview' && !unavailable && noSlots && <aside className="slots-notice" aria-label={t('ui.2cc04b7cf152')}>
      <Icon name="info" size={20} />
      <div id="slots-unavailable" role="status"><strong>{t('ui.1f1133c06dc3')}</strong><span>{t('ui.a8db62c47266')}</span></div>
      {profiles.length > 0 && !limitReached && can(user, 'sessions.create') && <button className="button primary small" type="button" onClick={onCreate}>{t('ui.41c64fd5c674')}</button>}
    </aside>}
    {page === 'overview' && <div className="sessions-page-content">
      <section className="content-section overview-sessions" aria-labelledby="my-sessions-heading">
        <div className="section-heading sessions-section-heading">
          <div>
            <h2 id="my-sessions-heading">{t('ui.20fa69627c53')}</h2>
            {(sessionLimit > 0 || active > 0) && <p>{sessionLimit > 0 ? t('ui.9e006a0af9d2', { p0: active, p1: Math.min(mine.length, sessionLimit), p2: sessionLimit }) : t('ui.aecfbbbf7591', { p0: active })}</p>}
          </div>
          {can(user, 'sessions.stop') && releasable.length > 1 && <div className="bulk-actions">
            {targets.length && !savable ? <>
              <span><TranslatedText message="copy.App.ddde06cc" values={{ p0: targets.length }} /></span>
              <button type="button" className="text-button danger" disabled={bulkBusy} onClick={() => void releaseAll()}>{bulkBusy ? t('ui.e85da2d59b06') : t('ui.48d417de363d')}</button>
              <button type="button" className="text-button" disabled={bulkBusy} onClick={() => setBulkTargets(new Set())}>{t('ui.8fbe9b75cbdf')}</button>
            </> : <button type="button" className="text-button danger" onClick={() => {
              setBulkError('');
              setBulkTargets(new Set(releasable.map(session => session.id)));
            }}>{t('ui.2e0dabca3682')}{releasable.length})</button>}
          </div>}
        </div>
        {saved.error && <p className="inline-error" role="alert">{saved.error}</p>}
        {(loading || (saved.loading && !hasSessions)) ? <div className="loading-box">{t('ui.f416ed081b69')}</div> : hasSessions ? <div className="session-grid">
          {mine.map(session =>
            <SessionCard key={session.id} canManage={canViewDiagnostics} session={session}
              host={hostMap.get(session.hostId)} profile={profileMap.get(session.profileId)}
              onRepeat={can(user, 'sessions.create') && !createDisabled ? () => { rememberLaunch(session.profileId, session.gpuMode === 'nvidia' ? 'nvidia' : 'software'); onCreate(); } : undefined}
              onRelease={() => onRelease(session.id)} busy={false} />)}
          {saved.items.map(item => <SavedSessionCard key={[item.id, item.requestId, item.state, item.persistent].join('/')}
            item={item} host={item.hostId ? hostMap.get(item.hostId) : undefined} limitReached={limitReached}
            onChange={() => { void saved.refresh(); onRefresh(); }} />)}
        </div> : <div className="session-grid session-grid-empty">
          <article className="session-card session-create-card interactive-card" data-disabled={createDisabled || undefined}>
            <div className="session-card-icon"><Icon name="plus" size={22} /></div>
            <div className="session-empty-copy">
              <h3><button type="button" className="card-primary-action" onClick={onCreate} disabled={createDisabled} title={createDisabledReason} aria-label={t('ui.9da159743e3b')} aria-describedby="new-session-card-description">{t('ui.8b90af14df43')}</button></h3>
              <p className="session-meta" id="new-session-card-description">{createDisabledReason || t('ui.a4fdb44ca8c7')}</p>
            </div>
            <Icon name="arrowRight" size={20} />
          </article>
        </div>}
      </section>
      {savable > 0 && <SessionConfirmDialog
        key={targets.map(session => [session.id, session.status, session.diskMode].join('/')).join(',')}
        bulk={{ count: targets.length, savable }} busy={bulkBusy} error={bulkError}
        onClose={() => setBulkTargets(new Set())} onConfirm={action => void releaseAll(action)} />}
      <div className="overview-collaboration"><QueueWidget /><SharedWithMe /></div>
    </div>}
    {page === 'hosts' && can(user, 'nodes.view') &&
      <section className="content-section hosts-page">
        <div className="section-heading"><div><h2>{t('ui.c2870d5d5a76')}</h2><p>{can(user, 'nodes.manage') ? t('ui.f2e949304c42') : t('ui.e9397edfed57')}</p></div></div>
        {shownHosts.length ?
          <div className="hosts-grid">
            {shownHosts.map(host => <HostCard key={host.id} host={host} canManage={can(user, 'nodes.manage')} layout="row" />)}
          </div>
          : <EmptyState icon="server" title={t('ui.1aa02ebe1ebc')} detail={t('ui.1533ebea70f9')} />}
      </section>}
    {page === 'admin' &&
      <AdminWorkspace section={adminSection} hosts={hosts} profiles={adminProfiles} sessions={sessions}
        allowLocalUsers={allowLocalUsers} onRefresh={onRefresh} onOpen={onOpen} onKill={onKill} />}
  </>;
}
