import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DeviceInfo } from './api';
import { Icon } from './icons';
import { t } from './i18n';
import './SessionTools.css';

export type InfoRow = [label: string, value: string | null | undefined, mono?: boolean, wide?: boolean];
type Group = { title: string; rows: InfoRow[] };
type Applications = DeviceInfo['apps'];

function asText(groups: Group[], applications?: Applications) {
  const lines: string[] = [];
  for (const section of groups) {
    lines.push('# ' + section.title);
    for (const [label, value] of section.rows) if (value) lines.push(label + ': ' + value);
    lines.push('');
  }
  if (applications?.length) {
    lines.push(t('ui.f363609539ca'));
    for (const app of applications) lines.push(app.package + (app.versionCode != null ? ' (' + app.versionCode + ')' : ''));
  }
  return lines.join('\n');
}

export function DeviceInformation({ panelId, active = true, groups, applications, refresh, meters, children }: {
  panelId?: string; active?: boolean; groups: Group[]; applications?: Applications;
  refresh?: { disabled: boolean; title: string; onClick: () => void };
  meters?: ReactNode; children?: ReactNode;
}) {
  const [copied, setCopied] = useState('');
  const [failed, setFailed] = useState(false);
  const [appQuery, setAppQuery] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setFailed(false);
      setCopied(key);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(''), 1400);
    } catch { setFailed(true); }
  };
  const apps = useMemo(() => (applications ?? []).filter(app =>
    app.package.toLowerCase().includes(appQuery.trim().toLowerCase())), [applications, appQuery]);

  return <div className="info-panel" id={panelId} role={panelId ? 'tabpanel' : undefined}
    aria-labelledby={panelId ? 'tool-tab-info' : undefined} hidden={!active}>
    <div className="log-head info-head">
      <div className="log-title"><h2>{t('ui.1ad70005bb4e')}</h2></div>
      <div className="log-actions">
        <button type="button" className="icon-button" disabled={!groups.length}
          onClick={() => void copy('all', asText(groups, applications))} title={t('ui.a976fab63b3d')} aria-label={t('ui.a976fab63b3d')}>
          <Icon name={copied === 'all' ? 'check' : 'copy'} size={17}/>
        </button>
        {refresh && <button type="button" className="icon-button" onClick={refresh.onClick} disabled={refresh.disabled}
          title={refresh.title} aria-label={t('ui.5ecad382f1c6')}><Icon name="refresh" size={17}/></button>}
      </div>
    </div>
    {failed && <div className="log-error" role="alert">{t('ui.235d113a9143')}</div>}
    {children}
    {groups.length > 0 && <div className="info-body">
      {meters}
      {groups.map(section => <section key={section.title} className="info-group">
        <h3 className={section === groups[0] ? 'sr-only' : undefined}>{section.title}</h3>
        <dl>{section.rows.map(([label, value, mono, wide]) => {
          if (!value) return null;
          const key = section.title + label;
          return <div key={label} className={'info-row' + (wide ? ' info-row-wide' : '')}>
            <dt>{label}</dt>
            <dd dir={mono ? 'ltr' : undefined} className={mono ? 'mono' : ''}>
              <button type="button" onClick={() => void copy(key, value)} title={t('ui.5a76c7edb54d')}>{value}</button>
              {copied === key && <span className="info-copied">{t('ui.d2d08c715ee6')}</span>}
            </dd>
          </div>;
        })}</dl>
      </section>)}
      {applications && <section className="info-group info-app-section">
        <h3 className="heading-with-count"><span>{t('ui.2eb2675b05e1')}</span><span className="count-pill">{applications.length}</span></h3>
        {applications.length > 6 && <input className="info-app-search" value={appQuery} onChange={event => setAppQuery(event.target.value)} placeholder={t('ui.0bf8c8268833')} aria-label={t('ui.18b756fb08e6')} />}
        {apps.length ? <ul className="info-apps">{apps.map(app => <li key={app.package}>
          <button type="button" className="mono" onClick={() => void copy('app' + app.package, app.package)}
            title={t('ui.1e6cd8c6da05')}>{app.package}</button>
          <span>{copied === 'app' + app.package ? t('ui.d2d08c715ee6')
            : app.versionCode != null ? t('ui.7c2e192bf8fa', { p0: app.versionCode }) : ''}</span>
        </li>)}</ul>
          : <p className="info-none">{applications.length ? t('ui.6bd686a24526') : t('ui.929cebc4b55c')}</p>}
      </section>}
    </div>}
  </div>;
}
