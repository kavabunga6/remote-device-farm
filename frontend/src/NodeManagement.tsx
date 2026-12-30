import { TranslatedText } from './TranslatedText';
import { useAccess } from './permissions';
import { t } from './i18n';
import { useEffect, useState } from 'react';
import type { Host, Profile } from './api';
import { Icon } from './icons';
import { AdminSearch } from './AdminSearch';
import { NodeSettingsDialog } from './NodeSettingsDialog';
import './NodeManagement.css';
import './AdminAgents.css';
import { HostCard } from './HostCard';
import { NodeRemovalDialog } from './NodeRemovalDialog';
import { AgentOnboardingDialog } from './AgentOnboardingDialog';
import { HeadingSlot } from './HeadingSlot';
import { nodePoolStats } from './node-statistics';
import { slotOccupancyLevel } from './host-availability';
import './slot-occupancy.css';

function NodePoolSummary({ hosts }: { hosts: Host[] }) {
  const stats = nodePoolStats(hosts);
  return <div className="node-pool-summary" aria-label={t('ui.5e90eda56e75')}>
    <div className="node-pool-card"><span className="cap">{t('ui.5e90eda56e75')}</span>
      <strong><TranslatedText message="copy.NodeManagement.15ae7f7d" values={{ p0: stats.online }} /></strong>
      <small>{t('nodes.pool.states', { offline: stats.offline, disabled: stats.disabled, total: hosts.length })}</small>
    </div>
    <div className="node-pool-card slot-occupancy" data-occupancy={slotOccupancyLevel(stats.total - stats.free, stats.total)}>
      <span className="cap">{t('ui.43ad61e9ff10')}</span><strong>{stats.free} / {stats.total}</strong>
      <small>{stats.total ? t('nodes.pool.freeOfTotal') : t('ui.563932f8be14')}</small>
    </div>
    <div className="node-pool-card"><span className="cap">{t('nodes.pool.gpuNodes')}</span>
      <strong>{stats.gpuUnknown === hosts.length ? t('ui.76848548e29c') : stats.gpuDetected}</strong>
      <small>{t('nodes.pool.gpuReady', { count: stats.gpuReady })}{stats.gpuUnknown > 0 && <> · {t('ui.76848548e29c')} ({stats.gpuUnknown})</>}</small>
    </div>
  </div>;
}

const selectedHostFromHash = () => {
  const [path, query] = window.location.hash.split('?');
  return path === '#/admin/nodes' ? new URLSearchParams(query).get('host') : null;
};

export function NodeManagement({ hosts, profiles = [], onRefresh }: { hosts: Host[]; profiles?: Profile[]; onRefresh: () => void }) {
  const can = useAccess();
  const [selectedId, setSelectedId] = useState<string | null>(selectedHostFromHash);
  useEffect(() => { const update = () => setSelectedId(selectedHostFromHash()); window.addEventListener('hashchange', update); return () => window.removeEventListener('hashchange', update); }, []);
  const closeNode = () => {
    setSelectedId(null);
    if (selectedHostFromHash()) { window.history.replaceState(null, '', '#/admin/nodes'); window.dispatchEvent(new HashChangeEvent('hashchange')); }
  };
  const [connectOpen, setConnectOpen] = useState(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('connect') === '1');
  const [removingId, setRemovingId] = useState<string>();
  const removing = hosts.find(host => host.id === removingId);
  const [nodeQuery, setNodeQuery] = useState('');
  const nodeNeedle = nodeQuery.trim().toLowerCase();
  const visibleHosts = nodeNeedle ? hosts.filter(host => [host.name, host.displayName, host.agentName, host.hostIp, host.id].some(value => (value ?? '').toLowerCase().includes(nodeNeedle))) : hosts;
  const selected = hosts.find(host => host.id === selectedId);
  return <section id="adm-nodes" className="content-section admin-tools"><div className="section-heading"><div><h2>{t('ui.f3a46c2f2b5c')}</h2><p>{t('ui.ba757a7d2c9d')}</p></div><HeadingSlot slot="actions">{can('nodes.credentials') && <button className="button primary small" type="button" onClick={() => setConnectOpen(true)}><Icon name="plus" size={16} />{t('ui.6e43edf6aded')}</button>}</HeadingSlot></div>
    {hosts.length > 0 && <NodePoolSummary hosts={hosts} />}
    {hosts.length > 1 && <div className="admin-filter-bar"><AdminSearch label={t('ui.f211301b5e9a')} placeholder={t('ui.621fad681f19')} value={nodeQuery} onChange={setNodeQuery}/>{nodeNeedle && <button type="button" className="button outline small" onClick={() => setNodeQuery('')}>{t('ui.407f871778d3')}</button>}</div>}
    {hosts.length && !visibleHosts.length ? <p className="agent-empty">{t('ui.1766b97ee90b')}</p> : null}
    {hosts.length ? <div className="node-overview-grid">{visibleHosts.map(host =>
      <HostCard key={host.id} host={host} canManage={can('nodes.manage')} className="node-overview"
        action={can('nodes.manage') && <button type="button" className="icon-button danger-icon"
          title={t('node.remove.title', { name: host.name })} aria-label={t('node.remove.title', { name: host.name })}
          onClick={() => setRemovingId(host.id)}><Icon name="trash"/></button>}/>
    )}</div> : <p className="agent-empty">{t('ui.6bfe8c2f019e')}</p>}
    {can('nodes.manage') && removing && <NodeRemovalDialog key={removing.id} host={removing}
      onClose={() => setRemovingId(undefined)} onRemoved={() => { setRemovingId(undefined); onRefresh(); }}/>}
    {can('nodes.manage') && selected && <NodeSettingsDialog key={selected.id} host={selected} profiles={profiles} onClose={closeNode} onRefresh={onRefresh} />}
    {selectedId && !selected && <p className="inline-warning"><TranslatedText message="copy.NodeManagement.6595a07c" values={{ p0: selectedId }} /></p>}
  {connectOpen && <AgentOnboardingDialog onClose={() => setConnectOpen(false)} onChanged={onRefresh} />}</section>;
}
