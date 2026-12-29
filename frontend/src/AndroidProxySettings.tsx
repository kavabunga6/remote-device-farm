import { useState } from 'react';
import { proxyApi, type AdminProxyPreset } from './android-proxy';
import { useProxyPresets } from './ProxyFields';
import { ProxyPresetForm } from './ProxyPresetForm';
import { SettingsSection } from './SettingsSection';
import { localizeText, t } from './i18n';
import { Icon } from './icons';

export function AndroidProxySettings() {
  const { presets, failed, loading, reload } = useProxyPresets(proxyApi.adminList);
  const [editing, setEditing] = useState<AdminProxyPreset>();
  const [removing, setRemoving] = useState<AdminProxyPreset>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function remove(item: AdminProxyPreset) {
    if (busy || loading || failed) return;
    setBusy(true);
    setError('');
    try {
      await proxyApi.remove(item);
      setRemoving(undefined);
      reload();
    } catch (e) {
      setRemoving(undefined);
      reload();
      setError(e instanceof Error ? localizeText(e.message) : t('ui.8f9c4884b8f9'));
    } finally { setBusy(false); }
  }

  function closeEditor() {
    setEditing(undefined);
    reload();
  }

  return <>
    <SettingsSection className="server-settings android-proxy-settings" headingId="android-proxy-title" title={t('androidProxy.presets')}>
      <p className="server-settings-description">{t('androidProxy.adminHelp')}</p>
      {presets.length > 0 && <ul aria-busy={loading}>
        {presets.map(item => <li key={item.id}>
          <div className="proxy-identity">
            <strong><bdi>{item.name}</bdi></strong>
            {item.host ? <bdi dir="ltr">{item.protocol.toUpperCase()} · <code>{item.host}:{item.port}</code></bdi>
              : <span>{t('androidProxy.missing')}</span>}
          </div>
          <div className="proxy-row-actions">
            {removing?.id === item.id && removing.revision === item.revision ? <>
              <button type="button" disabled={busy || loading || failed} className="button outline danger-text" onClick={() => void remove(removing)}>{t('ui.be99b1361201')}</button>
              <button type="button" disabled={busy} className="button outline" onClick={() => { setRemoving(undefined); setError(''); }}>{t('ui.8fbe9b75cbdf')}</button>
            </> : <>
              <button type="button" className="icon-button" disabled={busy || loading || failed}
                aria-label={t('androidProxy.edit', { name: item.name })} title={t('androidProxy.edit', { name: item.name })}
                onClick={() => { setRemoving(undefined); setError(''); setEditing(item); }}><Icon name="pencil"/></button>
              <button type="button" className="icon-button danger-icon" disabled={busy || loading || failed}
                aria-label={t('androidProxy.remove', { name: item.name })} title={t('androidProxy.remove', { name: item.name })}
                onClick={() => { setRemoving(item); setError(''); }}><Icon name="trash"/></button>
            </>}
          </div>
        </li>)}
      </ul>}
      {failed && <div role="alert">{t('androidProxy.listError')} <button type="button" className="text-button" onClick={reload}>{t('ui.5189135a6110')}</button></div>}
      {error && <div className="inline-error" role="alert">{error}</div>}
      <ProxyPresetForm onSaved={reload}/>
    </SettingsSection>
    {editing && <ProxyPresetForm preset={editing} onClose={closeEditor} onSaved={closeEditor}/>}
  </>;
}
