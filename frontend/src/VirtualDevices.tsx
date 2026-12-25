import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Host, type Profile, type VirtualDevice } from './api';
import { useAccess } from './permissions';
import { HardwareModelPicker } from './HardwareModelPicker';
import { profileOptionLabel } from './profile-catalog';
import { t } from './i18n';
import { requestKey } from './request-key';
import { Icon } from './icons';
import { SessionConfirmDialog } from './SessionConfirmDialog';
import './VirtualDevices.css';

const stateLabels = {
  off: 'ui.5a577d905660', queued: 'ui.b22a2454bd69', starting: 'ui.a207dbeaf97a',
  running: 'ui.0232a305412b', stopping: 'ui.546ea337315e', deleting: 'vd.deleting',
} as const;

export function AdbAddress({ address }: { address: string }) {
  return <code className="vd-address card-secondary-action" dir="ltr">{t('ui.51a9e8b802ee')}{address}</code>;
}

type FormProps = {
  hosts: Host[]; profiles: Profile[]; busy: boolean;
  onCreate: (body: Parameters<typeof api.createPhone>[0], key: string) => void; cancel: () => void;
};

function CreatePhone({ hosts, profiles, busy, onCreate, cancel }: FormProps) {
  const allowed = useAccess();
  const phones = profiles.filter(item => item.enabled !== false && !item.id.startsWith('device-') &&
    (!item.deviceType || item.deviceType === 'mobile'));
  const [name, setName] = useState('');
  const [profileId, setProfile] = useState(phones[0]?.id ?? '');
  const [model, setModel] = useState<string>();
  const [hostId, setHost] = useState('');
  const profile = phones.find(item => item.id === profileId);
  const last = useRef<{ body: string; key: string } | null>(null);
  const nodes = hosts.filter(host => !model || host.androidHardwareModels);
  const compatible = (!hostId || nodes.some(item => item.id === hostId)) && (!model || nodes.length > 0);
  return <form className="vd-form" onSubmit={event => {
    event.preventDefault();
    const body = { name: name.trim(), profileId, hostId: hostId || null, model };
    const signature = JSON.stringify(body);
    if (last.current?.body !== signature) last.current = { body: signature, key: requestKey() };
    onCreate(body, last.current.key);
  }}>
    <fieldset disabled={busy}>
      <label><span>{t('ui.0918b4ba9268')}</span>
        <input required value={name} onChange={event => setName(event.target.value)} maxLength={60} />
      </label>
      <label><span>{t('ui.599412c70ba3')}</span>
        <select required value={profileId} onChange={event => { setProfile(event.target.value); setModel(undefined); }}>
          {!profile && <option value="">{t('ui.359497aff53e')}</option>}
          {phones.map(item => <option key={item.id} value={item.id}>{profileOptionLabel(item, phones)}</option>)}
        </select>
      </label>
      {(allowed('sessions.configure') || (allowed('sessions.launchOptions') && profile?.launchOverridesAllowed)) &&
      <HardwareModelPicker profile={profile} value={model} onChange={value => {
        setModel(value);
        if (value && !hosts.find(host => host.id === hostId)?.androidHardwareModels) setHost('');
      }} />}
      <label><span>{t('ui.e77a383ee52d')}</span>
        <select value={hostId} onChange={event => setHost(event.target.value)}>
          <option value="">{t('vd.any')}</option>
          {nodes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
    </fieldset>
    <div className="vd-actions">
      {!compatible && <small role="alert">{t('vd.incompatible')}</small>}
      <div className="vd-buttons">
        <button type="button" className="button outline small" disabled={busy} onClick={cancel}>{t('ui.8fbe9b75cbdf')}</button>
        <button className="button primary small" disabled={busy || !profile || !name.trim() || !compatible}>{t('vd.create')}</button>
      </div>
    </div>
  </form>;
}

export function VirtualDevices({ hosts, profiles, onRefresh }: Pick<FormProps, 'hosts' | 'profiles'> & { onRefresh: () => void }) {
  const allowed = useAccess();
  const [items, setItems] = useState<VirtualDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [stopping, setStopping] = useState<VirtualDevice>();
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const active = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    active.current?.abort();
    const request = active.current = new AbortController();
    try {
      const result = await api.phones(request.signal);
      if (!request.signal.aborted) { setItems(result.devices); setReadError(''); }
    } catch (reason) {
      if (!request.signal.aborted) { setItems([]); setReadError(String(reason)); }
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => { clearInterval(timer); active.current?.abort(); };
  }, [load]);
  async function perform(task: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await task();
      setConfirm(undefined);
      setStopping(undefined);
      setCreating(false);
      onRefresh();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { await load(); setBusy(false); }
  }
  return <section className="content-section vd-panel" aria-labelledby="vd-heading">
    <div className="section-heading vd-heading">
      <h2 id="vd-heading">{t('vd.title')}</h2>
      {!creating && allowed('sessions.create') && <button className="button outline small" disabled={busy}
        onClick={() => { setError(''); setCreating(true); setConfirm(undefined); }}>
        <Icon name="plus" size={16} />{t('vd.create')}</button>}
    </div>
    {creating && <CreatePhone hosts={hosts} profiles={profiles} busy={busy} cancel={() => { setCreating(false); setError(''); }}
      onCreate={(body, key) => void perform(() => api.createPhone(body, key))} />}
    {!stopping && (error || readError) && <p role="alert" className="inline-error">{error || readError}</p>}
    {stopping?.sessionId && <SessionConfirmDialog key={stopping.sessionId} busy={busy} error={error}
      context={{ id: stopping.sessionId, profile: stopping.name, host: hosts.find(host => host.id === stopping.hostId)?.name }}
      canSave={Boolean(stopping.diskMode)} saved={stopping.persistent}
      onClose={() => { setStopping(undefined); setError(''); }}
      onConfirm={action => void perform(() => api.releaseSession(stopping.sessionId!, action))} />}
    {items.map(item => {
      const off = item.state === 'off';
      const removing = confirm === item.id;
      const deletable = off || item.state === 'deleting';
      return <article className="vd-row" key={item.id}>
        <div className="vd-title">
          <strong>{item.name}</strong>
          <small>{[item.profileName, item.model, item.diskMode === 'temporary' ? t('vd.choice') : item.persistent ? t('vd.saved') : item.state === 'running' && t('vd.clean')].filter(Boolean).join(' · ')}</small>
          {item.adbAddress && item.state === 'running' && allowed('sessions.adb') && <AdbAddress address={item.adbAddress} />}
        </div>
        <span className="vd-state" data-state={item.state}>
          {off && (item.errorCode || item.queueState === 'expired') ? t('vd.failed') : t(stateLabels[item.state])}
        </span>
        {removing && deletable && <span className="vd-warning">{t('vd.confirm')}</span>}
        <div className="vd-buttons">
          {item.state === 'running' && item.sessionId && <a className="button outline small" href={'#/session/' + item.sessionId}>{t('ui.ea1f40824607')}</a>}
          {off && !removing && allowed('sessions.create') && <button className="button outline small" disabled={busy || creating}
            onClick={() => void perform(() => api.phoneAction(item.id, 'start'))}>{t('ui.c9d2fdd1623c')}</button>}
          {!deletable && allowed('sessions.stop') && <button className="button danger small" disabled={busy || creating || item.state === 'stopping' || (item.state === 'running' && !item.sessionId)}
            onClick={() => {
              if (item.state === 'running') { setError(''); setStopping(item); }
              else void perform(() => api.phoneAction(item.id, 'stop', item.requestId));
            }}>{t('ui.3396400da0c4')}</button>}
          {deletable && allowed('sessions.stop') && <>
            {removing && <button className="button outline small" disabled={busy} onClick={() => setConfirm(undefined)}>{t('ui.8fbe9b75cbdf')}</button>}
            <button className="button small danger" disabled={busy || creating}
              onClick={() => removing ? void perform(() => api.deletePhone(item.id)) : setConfirm(item.id)}>{t('ui.be99b1361201')}</button>
          </>}
        </div>
      </article>;
    })}
  </section>;
}
