import { TranslatedText } from './TranslatedText';
import { localizeText, t } from './i18n';
import { useState } from 'react';
import { api, type DeviceSession } from './api';
import { DEVICE_KIND_LABEL, type RentableDevice } from './devices';
import { Icon } from './icons';
import { browserLabel } from './browser-label';

// Separate from CreateSessionModal on purpose: a physical phone has no profile, GPU mode or slot.
export function RentDeviceModal({ devices, onClose, onRented, title, description }: {
  devices: RentableDevice[]; onClose: () => void; onRented: (session: DeviceSession) => void; title?: string; description?: string;
}) {
  const options = devices.map(({ host, device }) => ({ host, device, key: JSON.stringify([host.id, device.kind, device.id]) }));
  const [selected, setSelected] = useState(options[0]?.key ?? '');
  const [engine, setEngine] = useState('');
  const [version, setVersion] = useState('');
  const browsers = devices.length > 0 && devices.every(({ device }) => device.kind === 'browser');
  const engines = [...new Set(options.map(({ device }) => device.browserName).filter((value): value is NonNullable<typeof value> => Boolean(value)))];
  const versions = [...new Set(options.filter(({ device }) => !engine || device.browserName === engine).map(({ device }) => device.browserVersion).filter((value): value is string => Boolean(value)))];
  const visible = options.filter(({ device }) => (!engine || device.browserName === engine) && (!version || device.browserVersion === version));
  const selectedDevice = visible.find(option => option.key === selected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !selectedDevice) return;
    setBusy(true); setError('');
    const { host, device } = selectedDevice;
    try { onRented(await api.rentDevice(host.id, device.kind, device.id)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('ui.4e84b16d0d9e')); setBusy(false); }
  };
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="modal rent-device-modal" role="dialog" aria-modal="true" aria-label={title ?? t('ui.2ae7dc61e871')} onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose(); }}>
      <div className="modal-top"><div><h2 id="rent-heading">{title ?? t('ui.2ae7dc61e871')}</h2><p className="modal-description">{description ?? t('ui.572fbe00f568')}</p></div><button type="button" className="icon-button" aria-label={t('ui.a7a4033657e8')} onClick={onClose} disabled={busy}><Icon name="close" size={19} /></button></div>
      <form onSubmit={event => void submit(event)}>
        {browsers && <div className="browser-toolbar">
          <label>{t('browser.engine')}<select disabled={busy} value={engine} onChange={event => { setEngine(event.target.value); setVersion(''); setSelected(''); }}><option value="">{t('browser.all')}</option>{engines.map(name => <option key={name} value={name}>{browserLabel({ browserName: name })}</option>)}</select></label>
          <label>{t('browser.version')}<select disabled={busy} value={version} onChange={event => { setVersion(event.target.value); setSelected(''); }}><option value="">{t('browser.all')}</option>{versions.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
        </div>}
        {devices.length ? <fieldset className="rent-device-list" disabled={busy}><legend className="sr-only">{t('ui.b336b96eb36f')}</legend>
          {visible.map(({ host, device, key }) => { return <label key={key} className={'rent-device' + (selected === key ? ' selected' : '')}>
            <input type="radio" name="device" value={key} checked={selected === key} onChange={() => setSelected(key)} />
            <span><strong>{device.model || device.id}</strong>{device.kind === 'browser' && <small>{browserLabel(device)}</small>}<small><TranslatedText message="copy.RentDeviceModal.a373164f" values={{ p0: DEVICE_KIND_LABEL[device.kind], p1: host.displayName || host.name }} /></small></span></label>; })}
        </fieldset> : <p className="empty-note" role="status">{t('ui.c4edbb38503a')}</p>}
        <div className="create-session-footer"><div className="create-launch-status" aria-live="polite">{error && <span className="create-error" role="alert">{localizeText(error)}</span>}</div>
          <button type="button" className="button" onClick={onClose} disabled={busy}>{t('ui.8fbe9b75cbdf')}</button>
          <button type="submit" className="button primary" disabled={busy || !selectedDevice}>{busy ? t('ui.4f5ff3d9ae22') : t('ui.26426ec56c9a')}</button></div>
      </form>
    </div>
  </div>;
}
