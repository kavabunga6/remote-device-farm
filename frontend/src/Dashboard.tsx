import { lazy, useEffect, useMemo, useState } from 'react';
import type { DeviceSession, Host, Profile, User } from './api';
import { getLanguage, getLocale, localizeText, t } from './i18n';
import { can, useAccess } from './permissions';
import { Icon } from './icons';
import { TranslatedText } from './TranslatedText';
import { SessionStartupProgress } from './SessionStartupProgress';
import { SessionStatusBadge } from './SessionStatusBadge';
import { QueueWidget } from './QueueWidget';
import { SharedWithMe } from './SharedWithMe';
import type { DevicePlatform } from './generated/device-contract';
import { availableSlots, hasLaunchAgent } from './host-availability';
import { HostCard } from './HostCard';
import { browserLabel } from './browser-label';
import { rememberLaunch } from './launch-preferences';
import { adminSectionInfo, type AdminSection } from './admin-navigation';
import type { Page } from './app-routes';

const AdminWorkspace = lazy(() => import('./AdminWorkspace').then(module => ({ default: module.AdminWorkspace })));

function formatDate(value: string | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function EmptyState({ icon, title, detail }: { icon: 'phone' | 'server'; title: string; detail: string }) {
  return <div className="empty-state"><div className="empty-icon"><Icon name={icon} size={27} /></div><h3>{title}</h3><p>{detail}</p></div>;
}

function SessionCard({ session, host, profile, onRelease, onRepeat, busy, canManage }: {
  session: DeviceSession; host?: Host; profile?: Profile; canManage?: boolean; onRelease: () => void; onRepeat?: () => void; busy: boolean;
}) {
  const allowed = useAccess();
  const canOpen = session.status !== 'stopped' && session.status !== 'stopping';
  const name = session.label || session.profileName || profile?.name || t('ui.85e2179937ff');
  const canRepeat = onRepeat && profile && (!session.deviceKind || session.deviceKind === 'emulator');
  return <article className={'session-card' + (canOpen ? ' interactive-card' : '')}>
    <div className="session-card-top">
      <div className="session-card-state"><div className="session-card-icon"><Icon name={session.deviceKind === 'browser' ? 'globe' : 'phone'} size={22} /></div><SessionStatusBadge status={session.status} /></div>
      {allowed('sessions.stop') && <button type="button" className="icon-button danger-icon card-secondary-action session-card-release" title={t('ui.d5682c76be4c')} aria-label={t('ui.d5682c76be4c')} onClick={onRelease} disabled={busy || !canOpen}><Icon name="power" size={18} /></button>}
    </div>
    <h3 title={session.label ? (session.profileName || profile?.name || '') : undefined}>{canOpen ? <a className="card-primary-action" href={'#/session/' + encodeURIComponent(session.id)} aria-label={t('copy.App.e973c6b1', { p0: name })}><span className="session-card-name">{name}</span><Icon name="arrowRight" size={18} /></a> : name}</h3>
    <p className="session-meta">{session.label && (session.profileName || profile?.name) ? <>{session.profileName || profile?.name}<span className="middle-dot">·</span></> : null}{session.deviceKind === 'browser' ? browserLabel(session) : session.deviceKind === 'ios-simulator' ? t('devices.kind.iosSimulator') : profile?.androidVersion ? `${t('ui.6d612a86bee4')} ${profile.androidVersion}` : t('ui.6d612a86bee4')} <span className="middle-dot">·</span> {session.hostName || host?.name || t('ui.e77a383ee52d')}</p>
    <div className="session-id">#{session.id.slice(0, 8)} <span>·</span> {formatDate(session.createdAt)}</div>
    <div className="session-card-footer">
      {session.status === 'starting' && <SessionStartupProgress progress={session.startupProgress} compact/>}
      {(canRepeat || (session.status === 'error' && canManage)) && <div className="session-card-actions">
        {canRepeat && <button type="button" className="button outline small card-secondary-action" onClick={onRepeat}><Icon name="plus" size={14}/>{t('ui.199b7ab0c3dc')}</button>}
        {session.status === 'error' && canManage && <a className="text-button card-secondary-action" href={'#/admin/journal?tab=logs&session=' + encodeURIComponent(session.id)}>{t('ui.102c44d966fa')}</a>}
      </div>}
    </div>
  </article>;
}

export function Dashboard({ enabledPlatforms, onOverviewReady, user, sessionLimitValue, hosts, profiles, adminProfiles, sessions, page, adminSection = 'sessions', loading, error, allowLocalUsers, browserLaunching = false, onRefresh, onCreate, onRequest, onOpen, onRelease, onKill, onReleaseAll }: {
  enabledPlatforms: DevicePlatform[]; user: User; sessionLimitValue: number; hosts: Host[]; profiles: Profile[]; adminProfiles: Profile[]; sessions: DeviceSession[]; page: Page; adminSection?: AdminSection; loading: boolean; error: string; allowLocalUsers: boolean;
  onRefresh: () => void | Promise<void>; onCreate: () => void; onRequest: (kind?: 'browser' | 'ios') => void; onOpen: (id: string) => void; onRelease: (id: string) => void; onKill: (id: string) => void;
  onReleaseAll: (sessions: DeviceSession[]) => Promise<boolean>; browserLaunching?: boolean; onOverviewReady?: () => void | (() => void);
}) {
  useEffect(() => {
    if (page === 'overview') return onOverviewReady?.();
  }, [page, onOverviewReady]);
  const canViewDiagnostics = can(user, 'logs.view');
  const shownHosts = can(user, 'nodes.view') ? hosts : hosts.filter(host => host.status === 'online' && !host.disabled);
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const hostMap = useMemo(() => new Map(hosts.map(host => [host.id, host])), [hosts, getLanguage()]);
  const profileMap = useMemo(() => new Map(profiles.map(profile => [profile.id, profile])), [profiles, getLanguage()]);
  const mine = sessions.filter(session => session.ownerId === user.id || !session.ownerId);
  const releasable = mine.filter(session => session.status !== 'stopped' && session.status !== 'stopping');
  const releaseAll = async () => {
    if (bulkBusy) return;
    setBulkBusy(true);
    try { if (await onReleaseAll(releasable)) setBulkConfirm(false); }
    finally { setBulkBusy(false); }
  };
  const sessionLimit = user.role === 'admin' ? 0 : sessionLimitValue;
  const limitReached = sessionLimit > 0 && sessions.filter(session => session.ownerId === user.id).length >= sessionLimit;
  const active = mine.filter(session => session.status === 'running' || session.status === 'starting').length;
  const sessionSummary = sessionLimit > 0
    ? t('ui.9e006a0af9d2', { p0: active, p1: Math.min(mine.length, sessionLimit), p2: sessionLimit })
    : active > 0 ? t('ui.aecfbbbf7591', { p0: active }) : null;
  const freeSlots = hosts.reduce((sum, host) => sum + availableSlots(host), 0);
  const noSlots = !loading && !error && enabledPlatforms.includes('android') && hasLaunchAgent(hosts, 'android') && freeSlots === 0 &&
    !hosts.some(host => (host.devices || []).some(device => device.platform !== 'android' && device.state === 'free' && enabledPlatforms.includes(device.platform) && hasLaunchAgent([host], device.platform)));
  const commonReason = !can(user, 'sessions.create') ? t('roles.permissionDenied') : loading ? t('ui.272592acf39c') : error ? t('ui.931ba9cd6604') : limitReached ? t('ui.d3fde0b38635', { p0: sessionLimit }) : undefined;
  const reason = (platform: DevicePlatform) => commonReason || (!enabledPlatforms.includes(platform) ? t('launch.platformDisabled')
    : !hasLaunchAgent(hosts, platform) ? t('launch.noAgent') : undefined);
  const createDisabledReason = reason('android'), browserReason = reason('web'), iosReason = reason('ios');
  const createDisabled = Boolean(createDisabledReason);
  return <>
    <div className="page-heading"><div><div className="breadcrumbs">{t('ui.3ef4a346c6df')}<span>/</span> {page === 'overview' ? t('ui.6b8377e0a6fa') : page === 'hosts' ? t('ui.f3a46c2f2b5c') : <>{t('ui.fe82037c693a')}<span>/</span> {adminSectionInfo[adminSection].title}</>}</div><div className="page-title-row"><h1>{page === 'overview' ? t('ui.6b8377e0a6fa') : page === 'hosts' ? t('ui.8e4cb48e8703') : adminSectionInfo[adminSection].title}</h1></div><p>{page === 'overview' ? t('ui.1169c0c2f63f') : page === 'hosts' ? t('ui.feefbed8bd52') : adminSectionInfo[adminSection].description}</p></div>
      <div className="heading-actions" id="page-heading-actions">
        {page === 'overview' && <>
          <button type="button" className="button primary" onClick={onCreate} disabled={createDisabled} title={createDisabledReason} aria-describedby={noSlots ? 'slots-unavailable' : undefined}><Icon name="plus" size={19} />{t('ui.6d612a86bee4')}</button>
          <button type="button" className="button primary" onClick={() => onRequest('browser')} disabled={Boolean(browserReason) || browserLaunching} aria-busy={browserLaunching || undefined} title={browserReason}><Icon name="globe" size={19} />{t('dashboard.launchBrowser')}</button>
          <button type="button" className="button primary" onClick={() => onRequest('ios')} disabled={Boolean(iosReason)} title={iosReason}><Icon name="phone" size={19}/>{t('devices.kind.iosSimulator')}</button>
        </>}
      </div>
    </div>
    {error && <div className="banner-error" role="alert"><Icon name="alert" size={18} /><span>{localizeText(error)}</span><button onClick={onRefresh}>{t('ui.5189135a6110')}</button></div>}
    {page === 'overview' && noSlots && <aside className="slots-notice" aria-label={t('ui.2cc04b7cf152')}>
      <Icon name="info" size={20} />
      <div id="slots-unavailable" role="status"><strong>{t('ui.1f1133c06dc3')}</strong><span>{t('ui.a8db62c47266')}</span></div>
    </aside>}
    {page === 'overview' && <div className="sessions-page-content">
      <section className="content-section overview-sessions" aria-labelledby="my-sessions-heading">
        <div className="section-heading sessions-section-heading">
          <div>
            <h2 id="my-sessions-heading">{t('ui.20fa69627c53')}</h2>
            {sessionSummary && <p>{sessionSummary}</p>}
          </div>
          {can(user, 'sessions.stop') && releasable.length > 1 && <div className="bulk-actions">
            {bulkConfirm ? <>
              <span><TranslatedText message="copy.App.ddde06cc" values={{ p0: releasable.length }} /></span>
              <button type="button" className="text-button danger" disabled={bulkBusy} onClick={() => void releaseAll()}>{bulkBusy ? t('ui.e85da2d59b06') : t('ui.48d417de363d')}</button>
              <button type="button" className="text-button" disabled={bulkBusy} onClick={() => setBulkConfirm(false)}>{t('ui.8fbe9b75cbdf')}</button>
            </> : <button type="button" className="text-button danger" onClick={() => setBulkConfirm(true)}>{t('ui.2e0dabca3682')}{releasable.length})</button>}
          </div>}
        </div>
        {loading && !mine.length ? <div className="loading-box">{t('ui.f416ed081b69')}</div> : mine.length ? <div className="session-grid">
          {mine.map(session => <SessionCard key={session.id} canManage={canViewDiagnostics} session={session} host={hostMap.get(session.hostId)} profile={profileMap.get(session.profileId)} onRepeat={can(user, 'sessions.create') ? () => { rememberLaunch(session.profileId, session.gpuMode === 'nvidia' ? 'nvidia' : 'software'); onCreate(); } : undefined} onRelease={() => onRelease(session.id)} busy={false} />)}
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
      <div className="overview-collaboration"><QueueWidget key={JSON.stringify([user.id, user.role, user.roleId, user.permissions])} /><SharedWithMe /></div>
    </div>}
    {page === 'hosts' && can(user, 'nodes.view') && <section className="content-section hosts-page"><div className="section-heading"><div><h2>{t('ui.c2870d5d5a76')}</h2><p>{can(user, 'nodes.manage') ? t('ui.f2e949304c42') : t('ui.e9397edfed57')}</p></div></div>{shownHosts.length ? <div className="hosts-grid">{shownHosts.map(host => <HostCard key={host.id} host={host} enabledPlatforms={enabledPlatforms} canManage={can(user, 'nodes.manage')} layout="row" />)}</div> : <EmptyState icon="server" title={t('ui.1aa02ebe1ebc')} detail={t('ui.1533ebea70f9')} />}</section>}
    {page === 'admin' && <AdminWorkspace enabledPlatforms={enabledPlatforms} section={adminSection} hosts={hosts} profiles={adminProfiles} sessions={sessions} allowLocalUsers={allowLocalUsers} onRefresh={onRefresh} onOpen={onOpen} onKill={onKill} />}
  </>;
}
