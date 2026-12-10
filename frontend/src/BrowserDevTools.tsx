import { useId } from 'react';
import { t } from './i18n';
import { Icon } from './icons';
import { useBrowserDevTools } from './useBrowserDevTools';
import './BrowserDevTools.css';

export type BrowserDevToolsProps = { sessionId: string; driverId: string; scope: string; enabled: boolean;
  visible: boolean; deskActive: boolean; onClose: () => void };
// React supports this boolean HTML attribute; a spread covers the installed typings' missing declaration.
const ephemeralFrame = { credentialless: true };

export function BrowserDevTools(props: BrowserDevToolsProps) {
  const model = useBrowserDevTools(props), selectId = useId();
  if (!props.visible) return null;
  const pending = model.loading || model.opening;
  const placeholder = !props.enabled ? 'browser.devtools.unavailable' : model.loading ? 'browser.devtools.loading'
    : model.targets.length ? 'browser.devtools.choose' : 'browser.devtools.empty';
  return <section className="browser-devtools" aria-label={t('browser.devtools.title')} aria-busy={pending}>
    <form className="browser-devtools-controls" onSubmit={event => { event.preventDefault(); void model.open(); }}>
      <label htmlFor={selectId}><span>{t('browser.devtools.tab')}</span><span className="browser-devtools-select">
        <select id={selectId} value={model.selectedTarget} disabled={!props.enabled || pending || !model.targets.length}
          onChange={event => model.select(event.target.value)}>
          <option value="" disabled>{t('browser.devtools.choose')}</option>
          {model.targets.map((target, index) => <option key={target.id} value={target.id}>
            {target.title ? `${index + 1} · ${target.title}` : t('browser.devtools.untitled', { number: index + 1 })}
          </option>)}
        </select><Icon name="chevronDown" size={16}/>
      </span></label>
      <button type="button" className="button outline browser-devtools-refresh" title={t('browser.devtools.refresh')}
        aria-label={t('browser.devtools.refresh')} disabled={!props.enabled || pending} onClick={() => void model.refresh()}><Icon name="refresh" size={17}/></button>
      <button type="submit" className="button primary browser-devtools-open" disabled={!props.enabled || pending || !model.selectedTarget}>{t('browser.devtools.open')}</button>
      <button type="button" className="button outline browser-devtools-close" title={t('browser.devtools.close')}
        aria-label={t('browser.devtools.close')} onClick={() => { model.closeFrame(); props.onClose(); }}><Icon name="close" size={18}/></button>
    </form>
    {model.error && <p className="browser-devtools-error" role="alert">{t('browser.devtools.error')}</p>}
    {model.frameUrl ? <iframe {...ephemeralFrame} key={model.frameUrl} className="browser-devtools-frame" src={model.frameUrl}
      title={t('browser.devtools.title')} sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer"
      onError={() => model.frameUrl && model.frameFailed(model.frameUrl)}/>
      : <div className="browser-devtools-placeholder" role="status"><Icon name="terminal" size={24}/><p>{t(placeholder)}</p></div>}
  </section>;
}
