import { useImperativeHandle, type Ref } from 'react';
import type { DeviceSession, User } from './api';
import { downloadFile as downloadKeyFile } from './browser-files';
import { getLocale, localizeText, t } from './i18n';
import { Icon } from './icons';
import { can } from './permissions';
import { TranslatedText } from './TranslatedText';
import { anchorSessionPanel } from './SessionMenu';
import { useSessionAdb } from './useSessionAdb';

export type SessionAdbControlHandle = { open: () => void; close: () => void };

function timeLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function SessionAdbControl({ sessionId, session, user, isPreparing, ref }: {
  sessionId: string;
  session: DeviceSession | null;
  user: User;
  isPreparing: boolean;
  ref?: Ref<SessionAdbControlHandle>;
}) {
  const { adbPortAccess, adbPublicKey, setAdbPublicKey, adbUserKey, adbKeyLoaded, newAdbKey, setNewAdbKey, privateKeyDownloaded, setPrivateKeyDownloaded, publicKeyDownloaded, setPublicKeyDownloaded, showCustomAdbKey, setShowCustomAdbKey, confirmKeyRotation, setConfirmKeyRotation, adbBusy, adbError, setAdbError, adbMenuOpen, setAdbMenuOpen, adbCopied, adbMenuRef, closeAdbMenu, loadAdbPublicKey, requestAdbPortAccess, createAdbUserKey, revokeAdbPortAccess, copyAdbCommand } = useSessionAdb(sessionId, session, user);
  const isRunning = session?.status === 'running';
  useImperativeHandle(ref, () => ({
    open: () => {
      setAdbMenuOpen(true);
      adbMenuRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
    },
    // Entering Desk hides the menu without discarding pending key downloads.
    close: () => setAdbMenuOpen(false),
  }), [setAdbMenuOpen, adbMenuRef]);

  if (isPreparing || !can(user, 'sessions.adb')) return null;
  return <div className="adb-title-control owner-only" ref={adbMenuRef}>
    <button
      type="button"
      className={'session-badge adb-title-badge' + (adbPortAccess ? ' active' : '')}
      onClick={() => adbMenuOpen ? closeAdbMenu() : setAdbMenuOpen(true)}
      title={adbPortAccess ? t('ui.dfa1a3f26e77', { p0: adbPortAccess.host, p1: adbPortAccess.port }) : t('ui.fd2fa455bc7b')}
      aria-label={t('ui.fd2fa455bc7b')}
      aria-description={adbPortAccess ? t('ui.d94f4b9d5f11') : t('ui.0eccdf74742b')}
      aria-expanded={adbMenuOpen}
      aria-controls="adb-access-menu"
      disabled={!isRunning && !adbPortAccess}
    >
      <Icon name="key" size={15} />{t('ui.72d0059de792')}<Icon name="chevronDown" size={15} />
    </button>
    {adbMenuOpen && <div className="adb-popover" ref={anchorSessionPanel} popover="manual" id="adb-access-menu" role="group" aria-label={t('ui.32fa37aeb6da')}>
      <div className="adb-popover-head"><div><strong>{t('ui.e48efbe38059')}</strong><p>{t('ui.20bc8956a42f')}</p></div><button type="button" className="adb-popover-close" aria-label={t('ui.e83df3ba80b6')} onClick={closeAdbMenu}><Icon name="close" size={16} /></button></div>
      {adbPortAccess && <button type="button" className="adb-copy-command" onClick={() => void copyAdbCommand()} aria-label={t('copy.SessionView.b2e214ec', { p0: adbPortAccess.host, p1: adbPortAccess.port })}><code>{t('ui.51a9e8b802ee')}{adbPortAccess.host}:{adbPortAccess.port}</code><Icon name={adbCopied ? 'check' : 'copy'} size={16} /><span>{adbCopied ? t('ui.d2d08c715ee6') : t('ui.1ecddf40bfeb')}</span></button>}
      {newAdbKey ? <div className="adb-key-created" role="status">
        <strong>{t('ui.06f0d3f8fdd3')}</strong>
        <p><TranslatedText message="copy.SessionView.c1d5a618" values={{ p0: <code>{t('ui.d8c2bd5fbdbf')}</code>, p1: <code>{t('ui.8694fc709bdb')}</code>, p2: <code>{t('ui.9702ab6bff62')}</code>, p3: <code>{t('ui.a14576083aa4')}</code>, p4: <code>{t('ui.8694fc709bdb')}</code>, p5: <code>{t('ui.42ba82468cd4')}</code> }} /></p>
        <div className="adb-key-downloads">
          <button type="button" className="button primary" onClick={() => { downloadKeyFile('adbkey', newAdbKey.privateKey); setPrivateKeyDownloaded(true); }}><Icon name="download" size={15} />{privateKeyDownloaded ? t('ui.9f0fe20e39c8') : t('ui.e5324bf11872')}</button>
          <button type="button" className="button outline" onClick={() => { downloadKeyFile('adbkey.pub', newAdbKey.publicKey); setPublicKeyDownloaded(true); }}><Icon name="download" size={15} />{publicKeyDownloaded ? t('ui.c3869d7ed2b5') : t('ui.49a05eedd8f1')}</button>
        </div>
        <p className="adb-key-hint"><TranslatedText message="copy.SessionView.0776d313" values={{ p0: <code>{t('ui.da641bf87627')}</code> }} /></p>
        <div className="adb-popover-actions"><button type="button" className="button subtle" onClick={closeAdbMenu} disabled={!privateKeyDownloaded || !publicKeyDownloaded}>{t('ui.ef05d57959cf')}</button><button type="button" className="text-button danger-text" onClick={() => { setNewAdbKey(null); setAdbMenuOpen(false); setAdbError(''); }}>{t('ui.74f4e22caf07')}</button></div>
      </div> : <>
        {adbUserKey ? <div className="adb-key-status"><Icon name="shield" size={17} /><div><strong>{t('ui.5b9558b15ecc')}</strong><small><TranslatedText message="copy.SessionView.eec6f383" values={{ p0: adbUserKey.fingerprint }} /></small></div></div> : <div className="adb-key-intro"><p>{t('ui.16a1b5eb0d5d')}</p><button type="button" className="button primary" onClick={() => void createAdbUserKey(false)} disabled={adbBusy || !adbKeyLoaded}>{adbBusy ? t('ui.c2f23e83210c') : t('ui.d221d47fee4d')}</button></div>}
        {(adbUserKey || adbPortAccess) && <div className="adb-port-section">
          {adbPortAccess ? <><p><TranslatedText message="copy.SessionView.0f1f030f" values={{ p0: <code>{adbPortAccess.host}:{adbPortAccess.port}</code>, p1: adbPortAccess.expiresAt ? t('copy.SessionView.7830d87f', { p0: timeLabel(adbPortAccess.expiresAt) }) : t('ui.897db6e39f60') }} /></p><button type="button" className="text-button" onClick={() => void revokeAdbPortAccess()} disabled={adbBusy}>{t('ui.79d8d58afd9c')}</button></> : <><p>{t('ui.ada4a19abb8b')}</p><button type="button" className="button subtle" onClick={() => void requestAdbPortAccess()} disabled={!isRunning || adbBusy}>{adbBusy ? t('ui.06b7aac26fa7') : t('ui.992a5e672c16')}</button></>}
        </div>}
        {adbUserKey && <div className="adb-key-secondary">
          {!confirmKeyRotation ? <button type="button" className="text-button" onClick={() => setConfirmKeyRotation(true)} disabled={adbBusy}>{t('ui.4a01473b61bb')}</button> : <div className="adb-rotate-confirm"><p>{t('ui.5db2b2cbfc30')}</p><div className="adb-popover-actions"><button type="button" className="button danger-light" onClick={() => void createAdbUserKey(true)} disabled={adbBusy}>{t('ui.e52c9dc94523')}</button><button type="button" className="text-button" onClick={() => setConfirmKeyRotation(false)} disabled={adbBusy}>{t('ui.8fbe9b75cbdf')}</button></div></div>}
        </div>}
        <div className="adb-key-secondary"><button type="button" className="text-button" onClick={() => setShowCustomAdbKey(value => !value)}>{showCustomAdbKey ? t('ui.82186a4b5d63') : adbUserKey ? t('ui.a0a8812c2b52') : t('ui.6f33967e1d78')}</button></div>
        {showCustomAdbKey && <div className="adb-custom-key"><p>{t('ui.68786935a66e')}{adbPortAccess ? t('ui.a4c11ad113fa') : ''}{adbUserKey ? t('ui.94185e702d32') : ''}</p><textarea value={adbPublicKey} onChange={event => setAdbPublicKey(event.target.value)} rows={3} spellCheck={false} aria-label={t('ui.f1c4fa73d22b')} placeholder={t('ui.ca2334b05672')} /><div className="adb-popover-actions"><label className="button outline adb-key-file">{t('ui.e5b30b603ca3')}<input type="file" accept=".pub,text/plain" onChange={event => { void loadAdbPublicKey(event.target.files?.[0]); event.target.value = ''; }} /></label><button type="button" className="button subtle" onClick={() => void requestAdbPortAccess()} disabled={!isRunning || adbBusy || !adbPublicKey.trim()}>{adbBusy ? t('ui.06b7aac26fa7') : t('ui.992a5e672c16')}</button></div></div>}
      </>}
      {adbError && <div className="inline-warning" role="alert">{localizeText(adbError)}</div>}
    </div>}
  </div>;
}
