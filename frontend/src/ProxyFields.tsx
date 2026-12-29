import { useEffect, useId, useState } from 'react';
import { blankProxy, proxyApi, type ProxyDraft, type ProxyPreset } from './android-proxy';
import type { ProfileNetwork } from './profiles-api';
import { t } from './i18n';
import { Icon } from './icons';
import './ProxyFields.css';

type Props = { value: ProxyDraft; onChange: (value: ProxyDraft) => void; disabled: boolean };

export function useProxyPresets<T extends ProxyPreset>(list: (signal: AbortSignal) => Promise<{ proxies: T[] }>) {
  const [presets, setPresets] = useState<T[]>([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setLoading(true);
    void list(controller.signal).then(result => {
      if (!controller.signal.aborted) setPresets(result.proxies);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [list, revision]);
  return { presets, failed, loading, reload: () => setRevision(n => n + 1) };
}

export function ProxyFields({ value, onChange, disabled, authHint }: Props & { authHint?: string }) {
  const hintId = useId();
  const change = (patch: Partial<ProxyDraft>) => onChange({ ...value, ...patch });
  return <>
    <div className="android-proxy-row android-proxy-endpoint">
      <label><span>{t('androidProxy.protocol')}</span>
        <select value={value.protocol} disabled={disabled}
          onChange={event => change({ protocol: event.target.value === 'socks5' ? 'socks5' : 'http' })}>
          {(['http', 'socks5'] as const).map(protocol => <option key={protocol} value={protocol}>{protocol.toUpperCase()}</option>)}
        </select>
      </label>
      <label><span>{t('androidProxy.host')}</span>
        <input value={value.host} disabled={disabled} dir="ltr" inputMode="decimal" autoComplete="off" maxLength={15}
          onChange={event => change({ host: event.target.value })}/>
      </label>
      <label><span>{t('ui.90947197f86b')}</span>
        <input value={value.port} disabled={disabled} dir="ltr" inputMode="numeric" autoComplete="off" maxLength={5}
          onChange={event => change({ port: event.target.value })}/>
      </label>
    </div>
    <label className="android-proxy-check"><input type="checkbox" checked={value.authenticate} disabled={disabled}
      onChange={event => change({ authenticate: event.target.checked, username: '', password: '' })}/>
      <span>{t('androidProxy.auth')}</span></label>
    {value.authenticate && <>
      <div className="android-proxy-row">
        <label><span>{t('ui.5be12bfe49ea')}</span>
          <input value={value.username} aria-describedby={authHint ? hintId : undefined} dir="auto" disabled={disabled} autoComplete="off" spellCheck={false} maxLength={255}
            onChange={event => change({ username: event.target.value })}/>
        </label>
        <label><span>{t('proxy.password')}</span>
          <input value={value.password} aria-describedby={authHint ? hintId : undefined} type="password" dir="auto" disabled={disabled} autoComplete="new-password" maxLength={255}
            onChange={event => change({ password: event.target.value })}/>
        </label>
      </div>
      {authHint && <small id={hintId}>{authHint}</small>}
      <small>{t('androidProxy.authHelp')}</small>
    </>}
  </>;
}

function PresetOptions({ presets, source, loading }: { presets: ProxyPreset[]; source: string; loading: boolean }) {
  const unknown = !['direct', 'offline', 'manual'].includes(source) && !presets.some(item => item.id === source);
  return <>
    {unknown && <option value={source} disabled>{t(loading ? 'ui.db491ef5033f' : 'androidProxy.missing')}</option>}
    {presets.map(item => <option key={item.id} value={item.id}>{item.name} · {item.protocol.toUpperCase()}</option>)}
  </>;
}

export function ProfileNetworkField({ value, onChange }: { value: ProfileNetwork; onChange: (network: ProfileNetwork) => void }) {
  const { presets, failed, loading, reload } = useProxyPresets(proxyApi.list);
  const source = typeof value === 'string' ? value : value.presetId;
  return <>
    <label className="profile-launch-field">
      <span>{t('androidProxy.profileDefault')}</span>
      <select value={source} aria-describedby="profile-network-help" onChange={event => {
        const next = event.target.value;
        onChange(next === 'direct' || next === 'offline' ? next : { presetId: next });
      }}>
        <option value="direct">{t('androidProxy.direct')}</option>
        <option value="offline">{t('androidProxy.offline')}</option>
        <PresetOptions presets={presets} loading={loading} source={source}/>
      </select>
    </label>
    <p className="profile-field-note" id="profile-network-help">{t('androidProxy.profileHint')}</p>
    {failed && <div role="alert">{t('androidProxy.listError')} <button type="button" className="text-button" onClick={reload}>{t('ui.5189135a6110')}</button></div>}
  </>;
}

export function ProxySelector({ offline = false, current, ...props }: Props & {
  offline?: boolean; current?: ProxyPreset; authHint?: string;
}) {
  const { value, disabled, onChange } = props;
  const { presets, failed, loading, reload } = useProxyPresets(proxyApi.list);
  // A preset may have been renamed or removed since this session started.
  const options = current ? [current, ...presets.filter(item => item.id !== current.id)] : presets;
  return <div className="android-proxy-fields">
    <label><span>{t('networkInspector.proxyShort')}</span>
      <select value={value.source} disabled={disabled} onChange={event => onChange(blankProxy(event.target.value))}>
        {offline && <option value="offline">{t('androidProxy.offline')}</option>}
        <option value="manual">{t('androidProxy.manual')}</option>
        <PresetOptions presets={options} loading={loading} source={value.source}/>
      </select>
    </label>
    {failed && <div role="alert">{t('androidProxy.listError')} <button type="button" className="text-button" onClick={reload}>{t('ui.5189135a6110')}</button></div>}
    {value.source === 'manual' && <ProxyFields {...props}/>}
  </div>;
}

export function LaunchProxy({ value, disabled, onChange }: {
  value: ProxyDraft | null; disabled: boolean; onChange: (value: ProxyDraft | null) => void;
}) {
  return <details className="create-setting-group create-disclosure android-proxy-launch">
    <summary><span>{t('androidProxy.title')}{value && <Icon name="check" size={16}/>}</span><Icon name="arrowDown" size={16}/></summary>
    <div className="create-settings-section">
      <label className="android-proxy-check">
        <input type="checkbox" checked={!!value} disabled={disabled}
          onChange={event => onChange(event.target.checked ? blankProxy('offline') : null)}/>
        <strong>{t('androidProxy.only')}</strong>
      </label>
      <small>{t('androidProxy.help')}</small>
      {value && <ProxySelector offline value={value} onChange={onChange} disabled={disabled}/>}
    </div>
  </details>;
}
