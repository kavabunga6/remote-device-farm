import { useEffect, useRef, useState } from 'react';
import { apiRequest } from './api';
import { Icon } from './icons';
import { DeviceArchivePicker, MAX_ARCHIVE_BYTES } from './DeviceArchivePicker';
import { t } from './i18n';

export function IosAppsPanel({ sessionId, enabled }: { sessionId: string; enabled: boolean }) {
  const base = '/sessions/' + encodeURIComponent(sessionId) + '/ios/apps';
  const [apps, setApps] = useState<string[]>([]), [selected, select] = useState('');
  const [file, choose] = useState<File | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    void apiRequest<{ bundleIds: string[] }>(base, { signal: ctrl.signal }).then(({ bundleIds }) => {
      if (!ctrl.signal.aborted) { setApps(bundleIds); select(bundleIds[0] ?? ''); }
    }).catch(() => { if (!ctrl.signal.aborted) setError(true); });
    return () => { ctrl.abort(); operation.current?.abort(); };
  }, [base]);
  async function submit(install: boolean) {
    if (operation.current || !enabled || (install ? !file || file.size > MAX_ARCHIVE_BYTES : !selected)) return;
    const ctrl = new AbortController(); operation.current = ctrl;
    setBusy(true); setError(false);
    try {
      if (install && file) {
        const { bundleId } = await apiRequest<{ bundleId: string }>(base, { method: 'POST', headers: { 'Content-Type': 'application/zip' },
          body: file, signal: ctrl.signal, timeoutMs: 185000 });
        setApps(previous => [...new Set([...previous, bundleId])]); select(bundleId);
        choose(null);
      } else {
        await apiRequest(base + '/launch', { method: 'POST', body: JSON.stringify({ bundleId: selected }), signal: ctrl.signal, timeoutMs: 35000 });
      }
    } catch { if (!ctrl.signal.aborted) setError(true); }
    finally { operation.current = null; if (!ctrl.signal.aborted) setBusy(false); }
  }
  return <div className="browser-tools-content ios-apps" aria-busy={busy}>
    <section>
      <h2>{t('ios.installTitle')}</h2>
      <p>{t('ios.appArchive')}</p>
      <form className="device-tool-form" onSubmit={e => { e.preventDefault(); void submit(true); }}>
        <DeviceArchivePicker label={t('ios.appArchive')} file={file} disabled={!enabled || busy}
          onChange={next => { choose(next); setError(false); }}/>
        <button className="button primary" disabled={!enabled || !file || file.size > MAX_ARCHIVE_BYTES || busy}>{t('ui.b7cd6fae08d9')}</button>
      </form>
      {file && file.size > MAX_ARCHIVE_BYTES && <p role="alert">{t('error.tooLarge')}</p>}
    </section>
    {apps.length > 0 && <section>
      <h2>{t('ios.launchTitle')}</h2>
      <p>{t('ios.launchHint')}</p>
      <form className="device-tool-form" onSubmit={e => { e.preventDefault(); void submit(false); }}>
        <select value={selected} aria-label={t('ui.39c4b42c8d11')} disabled={!enabled || busy} onChange={e => select(e.target.value)}>
          {apps.map(id => <option key={id}>{id}</option>)}
        </select>
        <button className="button primary" disabled={!selected || !enabled || busy}><Icon name="play" size={15}/>{t('ui.c9d2fdd1623c')}</button>
      </form>
    </section>}
    {error && <p className="banner-error" role="alert">{t('ios.appFailed')}</p>}
  </div>;
}
