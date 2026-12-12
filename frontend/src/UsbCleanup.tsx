import { useState } from 'react';
import { api, type Host, type HostDevice } from './api';
import { deviceStateLabel, physicalDevices } from './devices';
import { hostState } from './host-availability';
import { t } from './i18n';

export function UsbCleanup({ host, onRefresh }: { host: Host; onRefresh: () => void }) {
  const [pending, setPending] = useState('');
  const [message, setMessage] = useState('');
  const devices = physicalDevices(host.devices).filter(device => device.kind === 'usb-android' &&
    ['quarantined', 'cleaning', 'unverified'].includes(device.state));
  if (!devices.length && !message) return null;
  // Pausing new rentals still permits an administrator to recover a connected phone.
  const online = hostState({ ...host, disabled: false }) === 'online';
  async function retry(device: HostDevice) {
    if (pending || !online || device.kind !== 'usb-android') return;
    setPending(device.id); setMessage('');
    try {
      const { clean } = await api.sanitizeDevice(host.id, device.kind, device.id);
      setMessage(t(clean ? 'ui.c402808f1ab4' : 'ui.6499109e1a89', { p0: device.model || device.id }));
      onRefresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : t('ui.54c4abbfb464')); }
    finally { setPending(''); }
  }
  return <section className="node-settings-section node-usb-cleanup" aria-labelledby="node-usb-heading">
    <h3 id="node-usb-heading">{t('ui.d6371a43262b')}</h3>
    {devices.map(device => <div key={device.id} className="node-usb-device">
      <strong>{device.model || device.id}</strong>
      {device.model && device.model !== device.id && <small>{device.id}</small>}
      <small>{deviceStateLabel(device.state)}{device.reason && ' · ' + device.reason}</small>
      <button className="button outline danger small" type="button" disabled={Boolean(pending) || !online}
        onClick={() => void retry(device)}>{t(pending === device.id ? 'ui.4ad7ee0809e3' : 'ui.79f5e8bee339')}</button>
    </div>)}
    {message && <p role="status">{message}</p>}
  </section>;
}
