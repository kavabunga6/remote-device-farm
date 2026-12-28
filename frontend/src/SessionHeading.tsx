import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, type DeviceSession, type User } from './api';
import { getLocale, t } from './i18n';
import { Icon } from './icons';
import { can } from './permissions';
import { useNotifications } from './notifications';
import { SessionMenu } from './SessionMenu';
import { SessionStatusBadge } from './SessionStatusBadge';
import { slowStartDeadline } from './startup-progress';
import { TranslatedText } from './TranslatedText';

type SessionControls = {
  user: User;
  session: DeviceSession | null;
  sessionId: string;
  onChange: (session: DeviceSession) => void;
};

export type SessionHeadingProps = Omit<SessionControls, 'onChange'> & {
  onChange?: SessionControls['onChange'];
  compact?: boolean;
  profileName: string;
  shared: boolean;
  deskActive: boolean;
  onBack: () => void;
  onRelease?: (session: DeviceSession) => void;
  onKill?: (session: DeviceSession) => void;
  onUpdated: () => void;
  actions?: ReactNode;
  statusItems?: ReactNode;
  metadataRows?: ReactNode;
  metadataNote?: ReactNode;
  modes?: ReactNode;
};

function timeLabel(value: string | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function SlowStartNotice({ deadline }: { deadline: number }) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(false), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  return visible ? <div className="session-slow-start" role="status">
    <span><Icon name="alert" size={16}/>{t('session.slowStart')}</span>
  </div> : null;
}

export function SessionHeading({ user, session, sessionId, profileName, shared, deskActive,
  onBack, onRelease, onKill, onChange, onUpdated, actions, statusItems, metadataRows, metadataNote, modes, compact }: SessionHeadingProps) {
  const [sessionActionsOpen, setSessionActionsOpen] = useState(false);
  const sessionMetadataRef = useRef<HTMLDetailsElement>(null);
  const [renaming, setRenaming] = useState(false);
  const [labelDraft, setLabelDraft] = useState('');
  const { notifyError } = useNotifications();
  const request = useRef({ active: true });
  useEffect(() => {
    const current = { active: true };
    request.current = current;
    setRenaming(false);
    setSessionActionsOpen(false);
    return () => { current.active = false; };
  }, [sessionId]);
  async function saveLabel() {
    if (!onChange) return;
    const current = request.current;
    try {
      const next = await api.renameSession(sessionId, labelDraft.trim() || null);
      if (current.active) { onChange(next); setRenaming(false); onUpdated(); }
    } catch (error) { if (current.active) notifyError(t('ui.95a4589c92b0'), error); }
  }
  useEffect(() => {
    if (sessionMetadataRef.current) sessionMetadataRef.current.open = false;
    const closeOnOutside = (event: PointerEvent) => {
      const details = sessionMetadataRef.current;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      const details = sessionMetadataRef.current;
      if (event.key !== 'Escape' || !details?.open) return;
      event.preventDefault();
      event.stopPropagation();
      details.open = false;
      details.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutside, true);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside, true);
      document.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [sessionId, deskActive]);
  const metadata = <details ref={sessionMetadataRef} className="session-metadata">
              <summary className="session-badge" aria-label={t('ui.a1ea04f1a70b')} title={t('ui.a1ea04f1a70b')}><Icon name="info" size={16} /><span>{t('ui.a1ea04f1a70b')}</span><Icon name="chevronDown" size={16} /></summary>
              <div className="session-metadata-body"><dl><div><dt>{t('ui.e77a383ee52d')}</dt><dd>{session?.hostName || '—'}</dd></div><div><dt>{t('ui.f7aa03484689')}</dt><dd>#{sessionId.slice(0, 8)}</dd></div><div><dt>{t('ui.0a39fbc65169')}</dt><dd>{timeLabel(session?.createdAt)}</dd></div>
                {metadataRows}
              </dl>
              {metadataNote}
              {session?.adminAccess && session.ownerId === user.id && <p><TranslatedText message="copy.SessionView.f633173d" values={{ p0: session.adminAccess.username, p1: timeLabel(session.adminAccess.at) }} /></p>}</div>
            </details>;
  const rename = onChange && session && can(user, 'sessions.control') && session.ownerId === user.id
    ? () => { setLabelDraft(session.label || ''); setRenaming(true); } : null;
  const starting = session?.status === 'starting';
  const slowUntil = slowStartDeadline(session, Date.now());
  const release = onRelease && <button className="button danger owner-only" aria-label={t(starting ? 'ui.b37fe0616b64' : 'ui.73cf3a18cd74')} onClick={() => { if (session) onRelease(session); }} disabled={!session || session.status === 'stopped'}><Icon name="power" size={17} /><span>{t(starting ? 'ui.b37fe0616b64' : compact ? 'session.endShort' : 'ui.73cf3a18cd74')}</span></button>;
  return <header className="session-heading" data-compact={compact || undefined}>
      <div className="session-title-row">
        <div className="session-title-top">
          <button type="button" className="back-link" onClick={onBack} aria-label={t('ui.156552b7ff38')} title={t('ui.156552b7ff38')}><Icon name="chevronLeft" size={19} /></button>
            {renaming && rename
              ? <form className="rename-form" onSubmit={event => { event.preventDefault(); void saveLabel(); }}>
                <input id="session-label" value={labelDraft} maxLength={60} autoFocus aria-label={t('ui.6b8f3a2815e3')} placeholder={t('ui.b7fcc36a24ca')} onChange={event => setLabelDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setRenaming(false); }} />
                <button type="submit" className="button primary small">{t('ui.b4d30cae5289')}</button>
                <button type="button" className="button outline small" onClick={() => setRenaming(false)}>{t('ui.8fbe9b75cbdf')}</button>
              </form>
              : <div className="session-name"><h1 id="device-session-heading" title={session?.label ? session.label + ' · ' + profileName : profileName}>{session?.label || profileName}</h1>
                {compact ? metadata : rename && <button type="button" className="icon-button rename-button" data-tip={t('ui.89c8e0bb6537')} aria-label={t('ui.89c8e0bb6537')} onClick={rename}><Icon name="pencil" size={16}/></button>}</div>}
        </div>
        {slowUntil !== null && <SlowStartNotice key={slowUntil} deadline={slowUntil}/>}
        {compact ? <>
          {modes}
          <div className="session-top-actions">
            {!shared && (actions || rename || onKill) && <SessionMenu className="session-options" icon="more" label={t('ui.7075085d9334')} closeOnSelect={false}>
              {rename && <button type="button" data-close-menu onClick={rename}><Icon name="pencil" size={16}/>{t('ui.89c8e0bb6537')}</button>}
              {actions}
              {onKill && <button type="button" className="danger-text" data-close-menu title={t('ui.2fb16f9f1011')}
                onClick={() => { if (session) onKill(session); }} disabled={!session || session.status === 'stopped'}>
                <Icon name="power" size={16}/>{t('ui.5a8d400fc1c1')}</button>}
            </SessionMenu>}
            {release}
          </div>
        </> : <>
        {!shared && (actions || onRelease || onKill) && <button type="button" className="session-actions-toggle" aria-expanded={sessionActionsOpen} aria-controls="session-owner-actions" onClick={() => setSessionActionsOpen(open => !open)}>{t('ui.7696309c4251')}<Icon name={sessionActionsOpen ? 'close' : 'more'} size={18} /></button>}
        <div className="session-top-actions" id="session-owner-actions" data-expanded={sessionActionsOpen || undefined} onKeyDown={event => { if (event.key === 'Escape') { setSessionActionsOpen(false); document.querySelector<HTMLButtonElement>('.session-actions-toggle')?.focus(); } }}>
          {actions}
          {release}
          {onKill && <details className="session-more-actions owner-only" onKeyDown={event => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); } }}>
            <summary aria-label={t('ui.7075085d9334')} title={t('ui.7075085d9334')}><Icon name="more" size={20} /></summary>
            <div className="session-more-menu">
              <strong>{t('ui.ec879a5a3e40')}</strong>
              <p>{t('ui.2fb16f9f1011')}</p>
              <button type="button" className="button danger-outline" onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); if (session) onKill(session); }} disabled={!session || session.status === 'stopped'}>{t('ui.5a8d400fc1c1')}</button>
            </div>
          </details>}
        </div>
        </>}
      </div>
      {compact && session && <span className={session.status === 'running' ? 'sr-only' : undefined}><SessionStatusBadge status={session.status}/></span>}
      {!compact && <div className="session-status-row">
        <div className="session-status-items">
            {session && <SessionStatusBadge status={session.status} recovering={session.recovering} />}
            {statusItems}
            {metadata}
        </div>
        {modes}
      </div>}
    </header>;
}

export function SessionWarnings({ session, user, sessionId, onChange }: SessionControls) {
  const { notifyError } = useNotifications();
  const currentId = useRef<string | null>(null);
  useEffect(() => {
    currentId.current = sessionId;
    return () => { currentId.current = null; };
  }, [sessionId]);
  async function extendSession() {
    try {
      const next = await api.keepAlive(sessionId);
      if (currentId.current === sessionId) onChange(next);
    } catch (error) { if (currentId.current === sessionId) notifyError(t('ui.21178b2965ec'), error); }
  }
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setClock(Date.now()), 15_000); return () => window.clearInterval(timer); }, []);
  const idleLeftMs = session?.idleExpiresAt ? new Date(session.idleExpiresAt).getTime() - clock : null;
  const hardLeftMs = session?.expiresAt ? new Date(session.expiresAt).getTime() - clock : null;
  const idleWarning = session?.status === 'running' && session.ownerId === user.id && idleLeftMs !== null && idleLeftMs <= 10 * 60_000 && <div className="banner-warning session-idle-warning" role="status">
      <Icon name="alert" size={17} /><span title={t('ui.e1a23d943344')}><TranslatedText message="copy.SessionView.34b0e063" values={{ p0: Math.max(1, Math.ceil(idleLeftMs / 60_000)) }} /></span>
      <button type="button" className="button primary small" onClick={() => void extendSession()}>{t('ui.659ad690ef24')}</button>
    </div>;
  return <>{idleWarning}
    {session?.status === 'running' && hardLeftMs !== null && hardLeftMs <= 30 * 60_000 && <div className="banner-warning" role="status">
      <Icon name="alert" size={17} /><span><TranslatedText message="copy.SessionView.a54f5c0c" values={{ p0: new Date(session.expiresAt!).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' }) }} /></span>
    </div>}
  </>;
}
