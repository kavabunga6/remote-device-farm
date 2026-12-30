import type { Host, NodeOccupant } from './api';
import { getLocale, localizeText, t } from './i18n';
import { HostMeter, type NodeResources } from './NodeHealth';
import { NodeProviderStatus } from './NodeProviderStatus';
import { Icon } from './icons';
import { availableSlots, hostState } from './host-availability';
import { emulatorCpu } from './node-capacity';

function ResourceRow({ label, detail, value }: { label: string; detail?: string; value: number | null }) {
  return <div className="node-load-row">
    <div><strong>{label}</strong>{detail && <span title={detail}>{detail}</span>}
      <b>{value === null ? '—' : value + '%'}</b>
    </div>
    {value !== null && <HostMeter label={label} value={value} />}
  </div>;
}

function NodeLoad({ host, resources }: { host: Host; resources: NodeResources }) {
  const { gpu, availableMemory, freeDisk, cpuUsed, gpuLoads, memoryUsed, diskUsed } = resources;
  const gb = (value: number) => t('copy.NodeHealth.9030bbc4', { p0: value.toLocaleString(getLocale(), { maximumFractionDigits: 1 }) });
  const gpuModel = host.gpuModel || host.gpuVendor;
  return <section className="node-load">
    <div className="node-side-heading">
      <h3>{t('nodes.settings.load')}</h3>
      {!gpu.telemetryFresh ? <span>{t('ui.76848548e29c')}</span> :
        host.metricsSampledAt && <time dateTime={host.metricsSampledAt}>{new Date(host.metricsSampledAt).toLocaleTimeString(getLocale())}</time>}
    </div>
    <ResourceRow label={t('ui.db9a4c7d4c19')} value={cpuUsed}
      detail={host.cpuThreads || host.cpuCores ? t('copy.HostCard.a42937af', { p0: host.cpuThreads || host.cpuCores }) : host.architecture} />
    <ResourceRow label={t('ui.397211640533')} value={memoryUsed}
      detail={memoryUsed !== null && availableMemory != null ? gb((host.memoryMb - availableMemory) / 1024) + ' / ' + gb(host.memoryMb / 1024)
        : host.memoryMb > 0 ? gb(host.memoryMb / 1024) : undefined} />
    {gpuLoads.length ? gpuLoads.map(({ index, value }) =>
      <ResourceRow key={index} label={gpu.samples.length > 1 ? t('ui.79b303de256c') + index : t('ui.ea49523d744c')} detail={gpuModel} value={value} />)
      : <ResourceRow label={t('ui.ea49523d744c')} detail={gpuModel || gpu.status} value={null} />}
    <ResourceRow label={t('ui.cd9bad6b5a92')} value={diskUsed}
      detail={diskUsed !== null && freeDisk != null && host.diskTotalGb ? gb(host.diskTotalGb - freeDisk) + ' / ' + gb(host.diskTotalGb)
        : host.diskTotalGb ? gb(host.diskTotalGb) : undefined} />
  </section>;
}

type Props = {
  host: Host;
  resources: NodeResources;
  occupants: NodeOccupant[];
  occupancyLoading: boolean;
  occupancyError: string;
  busy: boolean;
  toggling: boolean;
  toggleAvailability: () => void;
  onClose: () => void;
};

export function NodeStatusPanel({ host, resources, occupants, occupancyLoading, occupancyError, busy, toggling, toggleAvailability, onClose }: Props) {
  const { activeSessions: active, disabled } = host;
  const now = resources.now;
  const live = hostState(host, now) === 'online';
  const hasSlots = availableSlots(host, now) > 0;
  const availability = disabled ? t('ui.882cfa197c1a')
    : !live ? t('ui.3cb13b63ae6e')
    : !hasSlots ? t('ui.563932f8be14')
    : emulatorCpu(host)?.free === 0 ? t('cpu.wait') : t('ui.03fa921fb628');
  const stateLabels = { starting: t('ui.a207dbeaf97a'), running: t('ui.0232a305412b'), stopping: t('ui.75adfadd9b91'), stopped: t('ui.d0dd0cfdf601'), error: t('ui.bf22dfeeba8b') };
  return <>
    <NodeLoad host={host} resources={resources} />
    <section className="node-occupancy">
      <div className="node-side-heading">
        <h3>{t('ui.80384178a7df')}</h3>
        <span className="node-occupied-count">{active}{host.maxSessions > 0 && active <= host.maxSessions && <> / {host.maxSessions}</>}</span>
      </div>
      {occupancyError && <p className="inline-error" role="alert">{localizeText(occupancyError)}</p>}
      {occupancyLoading ? <p>{t('ui.f416ed081b69')}</p> : occupants.length ? <ul>
        {occupants.map(item => <li className="interactive-card" key={item.slotIndex}>
          <span>#{item.slotIndex + 1}</span>
          <div>
            <strong><a className="card-primary-action" href={'#/session/' + encodeURIComponent(item.sessionId)}
              aria-label={t('copy.NodeManagement.e973c6b1', { p0: item.profileName })}
              onClick={event => { if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) onClose(); }}>
              {item.profileName}
            </a></strong>
            <small>{item.ownerName} · {stateLabels[item.state]}</small>
          </div>
        </li>)}
      </ul> : !occupancyError && active > 0 && <p>{t('ui.254edcbcdd2a')}</p>}
    </section>
    <section className="node-availability">
      <div className="node-side-heading">
        <h3>{availability}</h3>
        <button type="button" className={'button small ' + (disabled ? 'primary' : 'outline')} onClick={toggleAvailability} disabled={busy}>
          <Icon name={disabled ? 'play' : 'pause'} size={16} />
          {toggling ? t('ui.b001f5d8019b') : disabled ? t('ui.522b4d723dfd') : t('ui.55afd02c0436')}
        </button>
      </div>
      <p>{disabled ? t('ui.67234a94be0a') : t('nodes.settings.pauseHint')}</p>
    </section>
    <NodeProviderStatus host={host} />
  </>;
}
