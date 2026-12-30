import type { Host } from './api';
import { getLocale, t } from './i18n';
import { Icon } from './icons';
import { emulatorCpu } from './node-capacity';
import { NodeDialogHeader } from './NodeDialogHeader';
import { HostMeter, type NodeResources } from './NodeHealth';
import './NodeDiagnosticsDialog.css';

type Readings = { host: Host; resources: NodeResources };

const number = (value: number | undefined) => value == null ? '—' : value.toLocaleString(getLocale(), { maximumFractionDigits: 1 });
const gb = (value: number | undefined) => value == null ? t('ui.76848548e29c') : t('copy.NodeHealth.9030bbc4', { p0: number(value) });

function Processor({ host, resources }: Readings) {
  const cpu = emulatorCpu(host);
  const load = resources.cpuUsed == null ? null : host.cpuUsagePercent;
  const source = t('ui.b6859c41c53c') + (host.cpuSampleSeconds == null ? ''
    : t('copy.NodeHealth.c83419f2', { p0: number(host.cpuSampleSeconds) }));
  return <section className="node-processor">
    <div className="node-reading-heading">
      <h3>{t('ui.db9a4c7d4c19')}</h3>
      <span>{t('copy.NodeHealth.0b6f7acb', {
        p0: host.cpuThreads || host.cpuCores || '—', p1: host.cpuAllocatableCores ?? (host.cpuCores || '—'),
      })}</span>
    </div>
    <p>{host.cpuModel || host.architecture || t('ui.76848548e29c')}</p>
    <dl className="node-reading-pair">
      <div>
        <dt>{t('ui.d2ea22920256')}</dt>
        <dd>{load == null ? t('ui.76848548e29c') : number(load) + '%'}</dd>
      </div>
      <div>
        <dt>{t('ui.64de5bc5d912')}</dt>
        <dd>{cpu?.budget ?? t('ui.76848548e29c')}</dd>
      </div>
    </dl>
    <small>{load == null ? t('ui.d232c914bd55') : source}</small>
  </section>;
}

function Graphics({ host, resources: { gpu } }: Readings) {
  const samples = gpu.samples.length ? gpu.samples : [{ index: 0 }];
  const multiple = samples.length > 1;
  return <section className="node-gpu-summary" aria-label={t('ui.0625bacc72ad')}>
    <div className="node-reading-heading">
      <h3>{t('ui.ea49523d744c')}</h3>
      <span className="node-gpu-status" data-ready={gpu.ready}>{gpu.status}</span>
    </div>
    <p>{host.gpuModel || host.gpuVendor || t('ui.13876d820b45')}</p>
    <div className="node-gpu-stats">
      {samples.map(({ index, utilizationPercent, memoryUsedMb, memoryTotalMb }) =>
        <dl key={index} className="node-gpu-device node-reading-pair">
          <div>
            <dt>{multiple ? t('ui.e852ec0f9fd7', { p0: index }) : t('ui.c3c62108cf2d')}</dt>
            <dd>{utilizationPercent == null ? t('ui.76848548e29c') : number(utilizationPercent) + '%'}</dd>
          </div>
          <div>
            <dt>{multiple ? t('ui.bd87ea962cdf', { p0: index }) : t('ui.6b088449f998')}</dt>
            <dd>{memoryUsedMb == null && memoryTotalMb == null ? t('ui.76848548e29c')
              : t('ui.0577496921ac', { p0: number(memoryUsedMb), p1: number(memoryTotalMb) })}</dd>
          </div>
        </dl>)}
    </div>
  </section>;
}

function Storage({ label, percent, total, free, memory = false }: {
  label: string; percent: number | null; total?: number; free?: number; memory?: boolean;
}) {
  const size = (value?: number) => gb(memory && value != null ? value / 1024 : value);
  const known = total != null && total > 0;
  const used = known && free != null ? total - free : undefined;
  return <section className="node-storage">
    <div className="node-reading-heading">
      <h3>{label}</h3>
      <strong>{percent == null ? '—' : percent + '%'}</strong>
    </div>
    {percent != null && <HostMeter label={label} value={percent} />}
    <div className="node-storage-details">
      <span>{used == null ? t('ui.657c678d1ce1') : t('copy.NodeHealth.ab60364c', { p0: size(used) })}</span>
      <span>{free == null ? known ? size(total) : t('ui.76848548e29c')
        : t(memory ? 'copy.NodeHealth.8513c807' : 'copy.NodeHealth.c9c576b3', {
          p0: size(free), p1: known ? size(total) : t('ui.24007c1536f5'),
        })}</span>
    </div>
  </section>;
}

function AgentDetails({ host }: { host: Host }) {
  const cpu = host.agentCpuLimitCores;
  return <dl className="node-agent-readings">
    <div>
      <dt>{t('ui.37f517249285')}</dt>
      <dd>{host.agentVersion || t('ui.76848548e29c')}</dd>
    </div>
    <div>
      <dt>{t('ui.8c39bb691b95')}</dt>
      <dd>{host.agentBuild ? <code title={host.agentBuild}>{host.agentBuild.slice(0, 12)}</code>
        : host.agentVersion ? t('ui.2f0d0537f92f') : t('ui.d152f97cab26')}</dd>
    </div>
    <div>
      <dt>{t('ui.63ea7497db83')}</dt>
      <dd>{cpu == null ? t('ui.ccb166abc06b') : t('ui.db9a4c7d4c19') + ': ' + (cpu === 0 ? t('ui.cf2a13bd7f5b') : cpu)}
        {' · '}{t('copy.NodeHealth.8496e350', { p0: gb(host.agentMemoryLimitMb == null ? undefined : host.agentMemoryLimitMb / 1024) })}</dd>
    </div>
  </dl>;
}

export function NodeDiagnosticsDialog({ host, resources, onClose }: Readings & { onClose: () => void }) {
  return <div className="modal node-window node-diagnostics" role="dialog" aria-modal="true" aria-labelledby="node-diagnostics-title">
    <NodeDialogHeader host={host} now={resources.now} onClose={onClose} />
    <div className="node-diagnostics-body">
      <Processor host={host} resources={resources} />
      <Graphics host={host} resources={resources} />
      <Storage label={t('ui.397211640533')} percent={resources.memoryUsed} total={host.memoryMb} free={resources.availableMemory} memory />
      <Storage label={t('ui.bde0aff1af78')} percent={resources.diskUsed} total={host.diskTotalGb} free={resources.freeDisk} />
      <AgentDetails host={host} />
    </div>
    <footer className="node-diagnostics-actions">
      <a className="text-button" href={'#/admin/journal?host=' + encodeURIComponent(host.id) + '&tab=logs'}>{t('ui.5a8c27196f52')}</a>
      <button type="button" className="button outline" onClick={onClose}>
        <Icon name="chevronLeft" size={16} />{t('ui.bd8ca542a9bc')}
      </button>
    </footer>
  </div>;
}
