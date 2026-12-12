import { DeviceToolBar, DeviceToolSearch } from './DeviceToolBar';
import { useState } from 'react';
import { apiRequest } from './api';
import { t } from './i18n';
import { Icon } from './icons';
import { inspectElements, type InspectedElement } from './ios-inspector';
import { useIosDiagnosticTask } from './useIosDiagnosticTask';

export function IosInspector({ sessionId, connected }: { sessionId: string; connected: boolean }) {
  const task = useIosDiagnosticTask();
  const [nodes, setNodes] = useState<InspectedElement[] | null>(null), [selected, select] = useState(-1);
  const [query, filter] = useState(''), [collapsed, setCollapsed] = useState(new Set<number>());
  const [feedback, setFeedback] = useState('');
  function refresh() {
    setNodes(null); select(-1); setFeedback('');
    void task.run(async signal => {
      const { xml } = await apiRequest<{xml: string}>('/sessions/' + encodeURIComponent(sessionId) + '/ios/inspector', { signal, timeoutMs: 25000 });
      return inspectElements(xml);
    }, value => { setNodes(value); setCollapsed(new Set()); });
  }
  const needle = query.trim().toLocaleLowerCase();
  const hidden = new Set<number>();
  const rows = nodes?.filter(node => {
    if (needle) return [node.type, node.name, node.label].some(s => s.toLocaleLowerCase().includes(needle));
    if (hidden.has(node.parent) || collapsed.has(node.parent)) { hidden.add(node.index); return false; }
    return true;
  });
  const element = nodes?.[selected];
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); setFeedback(t('ui.d2d08c715ee6')); }
    catch { setFeedback(t('ui.235d113a9143')); }
  }
  function locator(strategy: string, value: string) {
    const code = 'driver.find_element(' + JSON.stringify(strategy) + ', ' + JSON.stringify(value) + ')';
    return <div className="ios-locator"><code dir="ltr">{code}</code>
      <button className="button outline" aria-label={t('browser.copy') + ' · ' + strategy} onClick={() => void copy(code)}><Icon name="copy" size={16}/></button></div>;
  }
  return <section className="browser-tools-content ios-diagnostic ios-inspector" aria-busy={task.busy}>
    <DeviceToolBar className="ios-diagnostic-actions">
      <DeviceToolSearch>
        <input type="search" aria-label={t('ios.findElement')} placeholder={t('ios.findElement')} value={query} onChange={e => filter(e.target.value)}/>
      </DeviceToolSearch>
      <button type="button" className="button outline" disabled={!connected || task.busy} onClick={refresh}>
        <Icon name="refresh" size={16}/>{t('ui.603e460bf59c')}
      </button>
    </DeviceToolBar>
    {task.failed && <p role="alert">{t('api.provider_unavailable')}</p>}
    {rows && (rows.length ? <ul className="ios-tree" aria-label={t('ios.inspector')}>{rows.map(node =>
      <li key={node.index} style={{paddingInlineStart: Math.min(node.depth, 8) * 20}}>
        {node.children && !needle && <button className="ios-branch" type="button" aria-label={node.name || node.type} aria-expanded={!collapsed.has(node.index)}
          onClick={() => setCollapsed(previous => { const next = new Set(previous); if (!next.delete(node.index)) next.add(node.index); return next; })}><Icon name="chevronDown" size={14}/></button>}
        <button type="button" className="ios-node" aria-pressed={selected === node.index} onClick={() => { select(node.index); setFeedback(''); }}>
          <code>{node.type.slice(15)}</code> {node.name || node.label}
        </button>
      </li>)}</ul> : <p>{t('ui.2ce1f37d53a8')}</p>)}
    {element && <div className="ios-node-detail">
      <div className="ios-node-heading"><strong>{element.label || element.name || element.type}</strong>
      <code dir="ltr">{element.type}{element.rect && ' · (' + element.rect + ')'}</code></div>
      {element.uniqueName && locator('accessibility id', element.name)}
      {locator('xpath', element.xpath)}
    </div>}
    {feedback && <span role="status">{feedback}</span>}
  </section>;
}
