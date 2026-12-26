import type { ReactNode } from 'react';
import { getLocale, t } from './i18n';
import type { DeviceSession, Host, Profile } from './api';
import { Icon } from './icons';
import { useAccess } from './permissions';
import { SessionStartupProgress } from './SessionStartupProgress';
import { SessionStatusBadge } from './SessionStatusBadge';

export function SessionCardFrame({ saved, canOpen, status, recovering, statusLabel, release, hint, title, meta, identity, children }: {
  saved?: boolean; canOpen?: boolean; recovering?: boolean; status: DeviceSession['status']; statusLabel?: string;
  release?: ReactNode; hint?: string; title: ReactNode; meta: ReactNode; identity: ReactNode; children: ReactNode;
}) {
  return <article className={'session-card' + (saved ? ' saved-session' : '') + (canOpen ? ' interactive-card' : '')}>
    <div className="session-card-top">
      <div className="session-card-state">
        <div className="session-card-icon"><Icon name="phone" size={22} /></div>
        <SessionStatusBadge status={status} recovering={recovering} label={statusLabel} />
      </div>
      {release}
    </div>
    <h3 title={hint}>{title}</h3>
    <p className="session-meta">{meta}</p>
    <div className="session-id">{identity}</div>
    <div className="session-card-footer">{children}</div>
  </article>;
}

function formatDate(value: string | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function SessionCard({ session, host, profile, onRelease, onRepeat, busy, canManage }: {
  session: DeviceSession; host?: Host; profile?: Profile; canManage?: boolean; onRelease: () => void; onRepeat?: () => void; busy: boolean;
}) {
  const allowed = useAccess();
  const canOpen = session.status !== 'stopped' && session.status !== 'stopping';
  const name = session.label || session.profileName || profile?.name || t('ui.85e2179937ff');
  const canRepeat = onRepeat && profile && (!session.deviceKind || session.deviceKind === 'emulator');
  return <SessionCardFrame status={session.status} recovering={session.recovering} canOpen={canOpen}
    hint={session.label ? (session.profileName || profile?.name || '') : undefined}
    release={allowed('sessions.stop') && <button type="button" className="icon-button danger-icon card-secondary-action session-card-release" title={t('ui.d5682c76be4c')} aria-label={t('ui.d5682c76be4c')} onClick={onRelease} disabled={busy || !canOpen}><Icon name="power" size={18} /></button>}
    title={canOpen ? <a className="card-primary-action" href={'#/session/' + encodeURIComponent(session.id)} aria-label={t('copy.App.e973c6b1', { p0: name })}><span className="session-card-name">{name}</span><Icon name="arrowRight" size={18} /></a> : name}
    meta={<>{session.label && (session.profileName || profile?.name) ? <>{session.profileName || profile?.name}<span className="middle-dot">·</span></> : null}{profile?.androidVersion ? `${t('ui.6d612a86bee4')} ${profile.androidVersion}` : t('ui.6d612a86bee4')} <span className="middle-dot">·</span> {session.hostName || host?.name || t('ui.e77a383ee52d')}</>}
    identity={<>#{session.id.slice(0, 8)} <span>·</span> {formatDate(session.createdAt)}</>}>
    {!session.recovering && session.status === 'running' && allowed('sessions.adb') && session.adbAddress && <code className="session-adb-address card-secondary-action" dir="ltr">{t('ui.51a9e8b802ee')}{session.adbAddress}</code>}
    {!session.recovering && session.status === 'starting' && <SessionStartupProgress progress={session.startupProgress} compact/>}
    {(canRepeat || (session.status === 'error' && canManage)) && <div className="session-card-actions">
      {canRepeat && <button type="button" className="button outline small card-secondary-action" onClick={onRepeat}><Icon name="plus" size={14}/>{t('ui.199b7ab0c3dc')}</button>}
      {session.status === 'error' && canManage && <a className="text-button card-secondary-action" href={'#/admin/journal?tab=logs&session=' + encodeURIComponent(session.id)}>{t('ui.102c44d966fa')}</a>}
    </div>}
  </SessionCardFrame>;
}
