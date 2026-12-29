import { useState } from 'react';
import { blankProxy, endpointFromDraft, proxyApi } from './android-proxy';
import { ProxyFields, useProxyPresets } from './ProxyFields';
import { localizeText, t } from './i18n';
import { Icon } from './icons';

export function AndroidProxySettings() {
  const { presets, failed, reload } = useProxyPresets();
  const [draft, setDraft] = useState(() => blankProxy());
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState('');
  const endpoint = endpointFromDraft(draft);
  async function save(id?: string) {
    if (busy || (!id && (!name.trim() || !endpoint))) return;
    setBusy(true); setError('');
    try {
      if (id) {
        await proxyApi.remove(id);
        setRemoving('');
      } else {
        await proxyApi.create(name.trim(), endpoint!);
        setDraft(blankProxy());
        setName('');
      }
      reload();
    } catch (e) {
      setError(e instanceof Error ? localizeText(e.message) : t('androidProxy.unconfirmed'));
    } finally { setBusy(false); }
  }
  return <section className="server-settings android-proxy-settings" aria-labelledby="android-proxy-title">
    <header><h2 id="android-proxy-title">{t('androidProxy.presets')}</h2><p>{t('androidProxy.adminHelp')}</p></header>
    {presets.length > 0 && <ul>
      {presets.map(item => <li key={item.id}>
        <span><bdi>{item.name}</bdi> · {item.protocol.toUpperCase()}</span>
        {removing === item.id ? <>
          <button type="button" disabled={busy} className="button outline danger-text" onClick={() => void save(item.id)}>{t('ui.be99b1361201')}</button>
          <button type="button" disabled={busy} className="button outline" onClick={() => setRemoving('')}>{t('ui.8fbe9b75cbdf')}</button>
        </> : <button type="button" className="icon-button danger-icon" disabled={busy}
          aria-label={t('androidProxy.remove', { name: item.name })} onClick={() => setRemoving(item.id)}><Icon name="trash"/></button>}
      </li>)}
    </ul>}
    {failed && <div role="alert">{t('androidProxy.listError')} <button className="text-button" onClick={reload}>{t('ui.5189135a6110')}</button></div>}
    <form onSubmit={event => { event.preventDefault(); void save(); }} aria-busy={busy}>
      <div className="android-proxy-fields">
        <label><span>{t('ui.0918b4ba9268')}</span>
          <input value={name} dir="auto" maxLength={64} disabled={busy} autoComplete="off" onChange={event => setName(event.target.value)}/>
        </label>
        <ProxyFields value={draft} onChange={setDraft} disabled={busy}/>
      </div>
      <div className="proxy-actions"><button type="submit" className="button primary" disabled={busy || !name.trim() || !endpoint}>{t('androidProxy.add')}</button></div>
    </form>
    {error && <div className="inline-error" role="alert">{error}</div>}
  </section>;
}
