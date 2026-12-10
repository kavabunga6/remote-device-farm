import { useEffect, useRef, useState } from 'react';
import { apiRequest } from './api';
import { t } from './i18n';

export function IosAppsPanel({ sessionId, enabled }: { sessionId: string; enabled: boolean }) {
  const base = '/sessions/' + encodeURIComponent(sessionId) + '/ios/apps';
  const [apps, setApps] = useState<string[]>([]), [selected, select] = useState('');
  const [file, choose] = useState<File | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    void apiRequest<{ bundleIds: string[] }>(base, { signal: ctrl.signal }).then(({ bundleIds }) => {
      if (!ctrl.signal.aborted) { setApps(bundleIds); select(bundleIds[0] ?? ''); }
    }).catch(() => { if (!ctrl.signal.aborted) setError(true); });
    return () => { ctrl.abort(); operation.current?.abort(); };
  }, [base]);
  async function submit(install: boolean) {
    if (operation.current || !enabled || (install ? !file : !selected)) return;
    const ctrl = new AbortController(); operation.current = ctrl;
    setBusy(true); setError(false);
    try {
      if (install && file) {
        const { bundleId } = await apiRequest<{ bundleId: string }>(base, { method: 'POST', headers: { 'Content-Type': 'application/zip' },
          body: file, signal: ctrl.signal, timeoutMs: 185000 });
        setApps(previous => [...new Set([...previous, bundleId])]); select(bundleId);
        choose(null); if (input.current) input.current.value = '';
      } else {
        await apiRequest(base + '/launch', { method: 'POST', body: JSON.stringify({ bundleId: selected }), signal: ctrl.signal, timeoutMs: 35000 });
      }
    } catch { if (!ctrl.signal.aborted) setError(true); }
    finally { operation.current = null; if (!ctrl.signal.aborted) setBusy(false); }
  }
  return <div className="browser-tools-content ios-apps" aria-busy={busy}>
    <form onSubmit={e => { e.preventDefault(); void submit(true); }}>
      <label><span>{t('ios.appArchive')}</span><input ref={input} type="file" accept=".zip,application/zip" disabled={!enabled || busy}
        onChange={e => { choose(e.target.files?.[0] ?? null); setError(false); }}/></label>
      <button className="button outline" disabled={!enabled || !file || file.size > 256 * 1024 ** 2 || busy}>{t('ui.b7cd6fae08d9')}</button>
    </form>
    {file && file.size > 256 * 1024 ** 2 && <p role="alert">{t('error.tooLarge')}</p>}
    {apps.length > 0 && <form onSubmit={e => { e.preventDefault(); void submit(false); }}>
      <label><span>{t('ui.39c4b42c8d11')}</span><select value={selected} disabled={!enabled || busy} onChange={e => select(e.target.value)}>
        {apps.map(id => <option key={id}>{id}</option>)}</select></label>
      <button className="button outline" disabled={!selected || !enabled || busy}>{t('ui.c9d2fdd1623c')}</button>
    </form>}
    {error && <p className="banner-error" role="alert">{t('ios.appFailed')}</p>}
  </div>;
}
