import { useEffect, useRef, useState } from 'react';
import { blankProxy, endpointFromDraft, proxyApi, type AdminProxyPreset } from './android-proxy';
import { ProxyFields } from './ProxyFields';
import { localizeText, t } from './i18n';
import { Icon } from './icons';

type Props = { onSaved: () => void } & (
  { preset: AdminProxyPreset; onClose: () => void } |
  { preset?: undefined; onClose?: undefined }
);

export function ProxyPresetForm({ preset, onSaved, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(preset?.name ?? '');
  const [draft, setDraft] = useState(() => preset ? {
    ...blankProxy(), host: preset.host ?? '', port: String(preset.port ?? ''), protocol: preset.protocol,
    authenticate: preset.hasCredentials === true,
  } : blankProxy());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const sameAddress = preset && preset.host === draft.host.trim() && preset.port === Number(draft.port) && preset.protocol === draft.protocol;
  const keep = preset?.hasCredentials && draft.authenticate && sameAddress && !draft.username && !draft.password;
  const endpoint = endpointFromDraft(keep ? { ...draft, authenticate: false } : draft);
  const unchanged = preset && sameAddress && name.trim() === preset.name && (keep || (!preset.hasCredentials && !draft.authenticate));
  const canSave = !busy && !unchanged && !!name.trim() && !!endpoint;

  async function save() {
    if (!canSave || !endpoint) return;
    setBusy(true);
    setError('');
    try {
      if (preset) {
        await proxyApi.update(preset.id, {
          name: name.trim(), proxy: endpoint, revision: preset.revision,
          credentials: keep ? 'keep' : draft.authenticate ? 'replace' : 'clear',
        });
      } else {
        await proxyApi.create(name.trim(), endpoint);
        setName('');
        setDraft(blankProxy());
      }
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? localizeText(e.message) : t('ui.8f9c4884b8f9'));
    } finally { setBusy(false); }
  }

  const form = <form onSubmit={event => { event.preventDefault(); void save(); }} aria-busy={busy}>
    {preset && <header>
      <h2 id="proxy-edit-title">{t('androidProxy.edit', { name: preset.name })}</h2>
      <button type="button" className="icon-button" disabled={busy} onClick={onClose} aria-label={t('ui.a7a4033657e8')}><Icon name="close"/></button>
    </header>}
    <div className="android-proxy-fields">
      <label><span>{t('ui.0918b4ba9268')}</span>
        <input value={name} dir="auto" maxLength={64} disabled={busy} autoComplete="off" onChange={event => setName(event.target.value)}/>
      </label>
      <ProxyFields value={draft} onChange={setDraft} disabled={busy}
        authHint={preset?.hasCredentials ? t(sameAddress ? 'androidProxy.keepLogin' : 'androidProxy.newLogin') : undefined}/>
    </div>
    {error && <div className="inline-error" role="alert">{error}</div>}
    <div className="proxy-actions">
      {preset && <button type="button" className="button outline" disabled={busy} onClick={onClose}>{t('ui.8fbe9b75cbdf')}</button>}
      <button type="submit" className="button primary" disabled={!canSave}>{t(preset ? 'ui.b4d30cae5289' : 'androidProxy.add')}</button>
    </div>
  </form>;
  if (!preset) return form;
  return <dialog ref={dialog} className="android-proxy-dialog proxy-preset-editor" aria-labelledby="proxy-edit-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>{form}</dialog>;
}
