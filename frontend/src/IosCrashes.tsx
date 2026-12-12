import { useEffect, useState } from 'react';
import { DeviceArchivePicker, MAX_ARCHIVE_BYTES } from './DeviceArchivePicker';
import { apiRequest } from './api';
import { downloadFile } from './browser-files';
import { getLocale, t } from './i18n';
import { useIosDiagnosticTask } from './useIosDiagnosticTask';

type Summary = { incident: string; bundleId: string; when: string; exception: string; thread: number };
type Report = Summary & { frames: { image: string; address: number; uuid: string; arch: string; offset: number; symbol: string }[];
  matched?: boolean; resolved?: number };

function reportText(report: Report) {
  return [report.bundleId, report.when, report.exception, report.incident, '',
    ...report.frames.map((f, index) => '#' + index + '  ' + f.image + '  0x' + f.address.toString(16) +
      (f.symbol ? '  ' + f.symbol : '  +0x' + f.offset.toString(16)) + (f.uuid ? '  [' + f.uuid + ' ' + f.arch + ']' : ''))].join('\n');
}

export function IosCrashes({ sessionId, canUpload }: { sessionId: string; canUpload: boolean }) {
  const base = '/sessions/' + encodeURIComponent(sessionId) + '/ios/crashes';
  const [reports, setReports] = useState<Summary[] | null>(null), [active, setActive] = useState<Report | null>(null);
  const [file, choose] = useState<File | null>(null);
  const task = useIosDiagnosticTask();
  // Loading is explicit so a hidden Desk widget never scans the node.
  function refresh() {
    setActive(null); setReports(null); choose(null);
    void task.run(signal => apiRequest<{reports: Summary[]}>(base, { signal, timeoutMs: 25000 }), result => setReports(result.reports));
  }
  function open(incident: string) {
    setActive(null); choose(null);
    void task.run(signal => apiRequest<Report>(base + '/' + encodeURIComponent(incident), { signal, timeoutMs: 25000 }), setActive);
  }
  function resolve() {
    if (!active || !file || file.size > MAX_ARCHIVE_BYTES || !canUpload) return;
    void task.run(signal => apiRequest<Report>(base + '/' + encodeURIComponent(active.incident) + '/symbolicate', {
      method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file, signal, timeoutMs: 185000,
    }), setActive);
  }
  useEffect(() => { if (!canUpload) choose(null); }, [canUpload]);
  return <section className="browser-tools-content ios-diagnostic" aria-busy={task.busy}>
    <div className="ios-diagnostic-actions"><button type="button" className="button outline" disabled={task.busy} onClick={refresh}>{t('ios.crashRefresh')}</button></div>
    {task.failed && <p role="alert">{t('ios.crashError')}</p>}
    {reports && (reports.length ? <ul className="ios-crash-list">{reports.map(report =>
      <li key={report.incident}><button className="ios-node" type="button" disabled={task.busy} aria-pressed={active?.incident === report.incident} onClick={() => open(report.incident)}>
        <strong dir="ltr">{report.bundleId}</strong> · {report.exception} <time dateTime={report.when}>{new Date(report.when).toLocaleString(getLocale())}</time>
      </button></li>)}</ul> : <p role="status">{t('ios.crashEmpty')}</p>)}
    {active && <>
      <div className="ios-diagnostic-actions"><strong>{t('ios.crashThread', { p0: String(active.thread) })}</strong>
        <button type="button" className="button outline" onClick={() => downloadFile(active.incident + '.txt', reportText(active), { type: 'text/plain' })}>{t('ui.535119bf3cc5')}</button></div>
      <pre className="ios-crash-stack" dir="ltr">{reportText(active)}</pre>
      {canUpload && <form className="device-tool-form" onSubmit={event => { event.preventDefault(); resolve(); }}>
        <span className="device-tool-hint">{t('ios.dsymArchive')}</span>
        <DeviceArchivePicker file={file} label={t('ios.dsymArchive')} disabled={task.busy} onChange={choose}/>
        <button className="button outline" disabled={!file || file.size > MAX_ARCHIVE_BYTES || task.busy}>{t('ios.symbolicate')}</button>
      </form>}
      {file && file.size > MAX_ARCHIVE_BYTES && <p role="alert">{t('error.tooLarge')}</p>}
      {active.matched !== undefined && <p role="status">{active.matched ? t('ios.symbolCount', { p0: String(active.resolved ?? 0) }) : t('ios.symbolMismatch')}</p>}
    </>}
  </section>;
}
