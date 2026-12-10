import { useRef, type ReactNode } from 'react';
import { CONSOLE_CATEGORIES, getConsoleCommands } from './console-commands';
import { t } from './i18n';
import { Icon } from './icons';
import { TranslatedText } from './TranslatedText';
import type { useSessionConsole } from './useSessionConsole';

type SessionConsoleState = ReturnType<typeof useSessionConsole>;

export function SessionConsolePanel({ console: state, active, running: isRunning, height: consoleHeight,
  resized, onResetSize: resetConsoleSize, heightHandle, canUpload, canUseAdb, uploading,
  onChooseFiles: chooseDeviceFiles, onOpenApps, onOpenAdb,
}: {
  console: SessionConsoleState;
  active: boolean;
  running: boolean;
  height: number;
  resized: boolean;
  onResetSize: () => void;
  heightHandle: ReactNode;
  canUpload: boolean;
  canUseAdb: boolean;
  uploading: boolean;
  onChooseFiles: (apkOnly?: boolean) => void;
  onOpenApps: () => void;
  onOpenAdb: () => void;
}) {
  const {
    command, setCommand, shellHistory, setShellHistory, shellBusy,
    suggestionsOpen, setSuggestionsOpen, suggestionIndex, setSuggestionIndex,
    catalogOpen, setCatalogOpen, catalogQuery, setCatalogQuery, catalogCategory, setCatalogCategory,
    consoleNotice, setConsoleNotice, setHistoryIndex, commandInputRef, terminalOutputRef,
    suggestions, catalogResults, insertConsoleHint, runCommand, handleCommandKeyDown,
  } = state;
  const categoryStripRef = useRef<HTMLDivElement>(null);
  return <div className="tool-content terminal-tool" id="tool-panel-console" role="tabpanel" aria-labelledby="tool-tab-console" data-catalog-open={catalogOpen || undefined} style={active ? undefined : { display: 'none' }}>
    <div className="terminal-topline"><div className="tool-header"><h2>{t('ui.415b2ea14558')}</h2><p>{t('ui.5a8b4be5b13d')}</p></div><div className="terminal-header-actions"><button type="button" className="console-size-reset icon-button" title={t('ui.acb4297e7d57')} aria-label={t('ui.acb4297e7d57')} onClick={resetConsoleSize} disabled={!resized}><Icon name="refresh" size={16} /></button><button type="button" className="console-catalog-toggle" aria-expanded={catalogOpen} aria-controls="console-catalog-panel" onClick={() => { setSuggestionsOpen(false); setCatalogOpen(open => !open); }}><TranslatedText message="copy.SessionView.debcf21d" values={{ p0: getConsoleCommands().length }} /></button><button type="button" className="terminal-clear" onClick={() => setShellHistory([])} disabled={!shellHistory.length} title={t('ui.20dd55101aa2')}>{t('ui.8965271d3c97')}</button></div></div>
    <div className="terminal-output" ref={terminalOutputRef} style={{ height: consoleHeight }} aria-live="polite">{shellHistory.length ? shellHistory.map((line, index) => <div className="terminal-entry" key={index}><div className="terminal-command"><span aria-hidden="true">{t('ui.77d57e39b407')}</span> {line.command}</div>{line.result?.stdout && <pre>{line.result.stdout}</pre>}{line.result?.stderr && <pre className="terminal-stderr">{line.result.stderr}</pre>}{line.error && <pre className="terminal-stderr">{line.error}</pre>}{line.result && <small><TranslatedText message="copy.SessionView.0f771496" values={{ p0: line.result.exitCode }} /></small>}</div>) : <div className="terminal-empty"><strong>{t('ui.fadad01443a1')}</strong><p>{t('ui.087d5eca2dbf')}</p></div>}{shellBusy && <div className="terminal-running"><span className="mini-spinner" />{t('ui.176e44dd22ac')}</div>}</div>
    {heightHandle}
    <div className="terminal-input-wrap">
      {catalogOpen && <div className="console-catalog" id="console-catalog-panel" aria-label={t('ui.0bf2af623b6f')} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setCatalogOpen(false); commandInputRef.current?.focus(); } }}>
        <div className="console-catalog-search"><input value={catalogQuery} onChange={event => setCatalogQuery(event.target.value)} placeholder={t('ui.d65f680ec9dc')} aria-label={t('ui.a8ea2fb17773')} /><span><TranslatedText message="copy.SessionView.8ce621ed" values={{ p0: catalogResults.length }} /></span></div>
        <div className="console-category-strip"><div className="console-catalog-categories" ref={categoryStripRef} role="group" aria-label={t('ui.9da251efb22a')}>
          {[{ id: 'all' as const, label: t('ui.215816bf4210') }, ...CONSOLE_CATEGORIES].map(category => <button key={category.id} type="button" className={catalogCategory === category.id ? 'active' : ''} aria-pressed={catalogCategory === category.id} onClick={event => { setCatalogCategory(category.id); event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }}>{category.label}</button>)}
        </div><button type="button" className="console-category-next" aria-label={t('ui.32b433b8b292')} onClick={() => { const strip = categoryStripRef.current; if (strip) strip.scrollBy({ left: strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 2 ? -strip.scrollWidth : strip.clientWidth * .75, behavior: 'smooth' }); }}><Icon name="arrowRight" size={16} /></button></div>
        <div className="console-catalog-list">
          {catalogResults.length ? catalogResults.map(hint => <div className="console-catalog-item" key={hint.access + ':' + hint.command}>
            <div className="console-catalog-item-head"><strong>{hint.label}</strong><span className={'console-access ' + hint.access}>{hint.access === 'console' ? hint.dynamic ? t('ui.9d822e803d95') : t('ui.a58f47dbc474') : hint.access === 'upload' ? t('ui.9088ca9c0de9') : t('ui.17875e55933e')}</span></div>
            <code>{hint.syntax}</code><p>{hint.description}</p>
            <small><b>{t('ui.773c42b456dd')}</b> {hint.arguments}</small><small><b>{t('ui.f8649416b729')}</b> {hint.example}</small>
            {hint.caution && <small className="console-caution">{hint.caution}</small>}
            {hint.access === 'console' && <button type="button" className="console-catalog-insert" onClick={() => insertConsoleHint(hint)} disabled={!isRunning || shellBusy}>{t('ui.e75dccf67c8c')}</button>}
            {hint.access === 'upload' && canUpload && <div className="console-catalog-actions">
              <button type="button" className="console-catalog-insert" onClick={() => chooseDeviceFiles(hint.action === 'upload-apk')} disabled={!isRunning || uploading}><Icon name="upload" size={15} />{hint.action === 'upload-apk' ? t('ui.52875137fc3f') : t('ui.e3663341c82c')}</button>
              {hint.action === 'upload-apk' && <button type="button" className="console-catalog-insert" onClick={() => { setCatalogOpen(false); onOpenApps(); }}>{t('ui.ce084d29dc24')}</button>}
            </div>}
            {hint.access === 'external' && canUseAdb && <button type="button" className="console-catalog-insert" onClick={onOpenAdb}>{t('ui.31803f334db2')}</button>}
          </div>) : <div className="console-catalog-empty">{t('ui.532865cd567e')}</div>}
        </div>
      </div>}
      {suggestionsOpen && suggestions.length > 0 && <div className="console-suggestions" id="console-command-hints" role="listbox" aria-label={t('ui.a811e7886752')}>
        {suggestions.map((hint, index) => <button key={hint.access + ':' + hint.command} id={'console-hint-' + index} type="button" role="option" aria-selected={suggestionIndex === index} className={suggestionIndex === index ? 'selected' : ''} onPointerDown={event => event.preventDefault()} onClick={() => insertConsoleHint(hint)}><span><strong>{hint.label}</strong><code>{hint.command}</code></span><small>{hint.access === 'console' ? hint.dynamic ? t('ui.9d822e803d95') : hint.category : hint.access === 'upload' ? t('ui.50dfcd25c152') : t('ui.d5077a203455')}</small></button>)}
        <div className="console-suggestions-help">{t('ui.2c3ffc82a569')}</div>
      </div>}
      <form className="terminal-input" onSubmit={runCommand}><span aria-hidden="true">{t('ui.77d57e39b407')}</span><input ref={commandInputRef} value={command} onChange={event => { setCommand(event.target.value); setCatalogOpen(false); setConsoleNotice(''); setHistoryIndex(null); setSuggestionIndex(-1); setSuggestionsOpen(Boolean(event.target.value.trim())); }} onFocus={() => { setCatalogOpen(false); if (command.trim()) setSuggestionsOpen(true); }} onBlur={() => setSuggestionsOpen(false)} onKeyDown={handleCommandKeyDown} placeholder={t('ui.c4f762e79442')} aria-label={t('ui.2c167f49ad58')} aria-autocomplete="list" aria-controls="console-command-hints" aria-expanded={suggestionsOpen && suggestions.length > 0} aria-activedescendant={suggestionsOpen && suggestionIndex >= 0 ? 'console-hint-' + suggestionIndex : undefined} disabled={!isRunning || shellBusy} spellCheck={false} autoComplete="off" /><button type="submit" disabled={!command.trim() || !isRunning || shellBusy} aria-label={t('ui.74f37caa1f86')}><Icon name="arrowRight" size={18} /></button></form>{consoleNotice && <div className="console-notice" role="alert">{consoleNotice}</div>}
    </div>
  </div>;
}
