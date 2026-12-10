import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest } from './api';
import { downloadFile } from './browser-files';
import { t } from './i18n';

export function IosDeviceLog({ sessionId }: { sessionId: string }) {
  const request = useRef<AbortController | null>(null);
  const [text, setText] = useState(''), [query, filter] = useState('');
  const [paused, pause] = useState(false), [failed, setFailed] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const refresh = useCallback(async () => {
    if (request.current || document.hidden || !panel.current?.getClientRects().length) return;
    const controller = new AbortController(); request.current = controller;
    try {
      const result = await apiRequest<{ text: string }>('/sessions/' + encodeURIComponent(sessionId) + '/ios/logs',
        { signal: controller.signal, timeoutMs: 15000 });
      if (!controller.signal.aborted) { setText(result.text); setFailed(false); }
    } catch { if (!controller.signal.aborted) { setFailed(true); setText(''); } }
    finally { if (request.current === controller) request.current = null; }
  }, [sessionId]);
  useEffect(() => {
    if (paused) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => { clearInterval(timer); request.current?.abort(); request.current = null; };
  }, [paused, refresh]);
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle ? text.split('\n').filter(line => line.toLocaleLowerCase().includes(needle)).join('\n') : text;
  return <div ref={panel} className="browser-tools-content ios-log-panel">
    <div className="browser-screen-controls">
      <input type="search" aria-label={t('ui.295dffaa0ab3')} placeholder={t('ui.295dffaa0ab3')} value={query} onChange={e => filter(e.target.value)}/>
      <button className="button outline" type="button" onClick={() => pause(!paused)}>{t(paused ? 'ui.a42aee58d60a' : 'ui.65530fd463ea')}</button>
      <button className="button outline" type="button" disabled={!shown} onClick={() => downloadFile('simulator.log', shown, { type: 'text/plain' })}>{t('ui.535119bf3cc5')}</button>
    </div>
    {failed ? <p role="alert">{t('api.provider_unavailable')}</p> : shown ? <pre className="ios-device-log" dir="ltr">{shown}</pre> :
      <p role="status">{t('ui.2ce1f37d53a8')}</p>}
  </div>;
}
