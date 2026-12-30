import type { Host, NodeSettingsInput, Profile } from './api';
import { TranslatedText } from './TranslatedText';
import { getLocale, t } from './i18n';
import { Icon } from './icons';
import { emulatorAvailable, hostState } from './host-availability';
import { cpuCapacityLabel, emulatorCpu, nodeSlotLimit, previewNodeCapacity, profilesExceedingSlot } from './node-capacity';

export type NodeDraft = Omit<NodeSettingsInput, 'disabled'>;

type Props = {
  host: Host;
  profiles: Profile[];
  form: NodeDraft;
  cpu: ReturnType<typeof emulatorCpu>;
  maxSlotCpu: number;
  now: number;
  busy: boolean;
  dirty: boolean;
  set: <K extends keyof NodeDraft>(key: K, value: NodeDraft[K]) => void;
};

function CapacityPreview({ host, cpu, now, busy, dirty, set, capacity }: Pick<Props, 'host' | 'cpu' | 'now' | 'busy' | 'dirty' | 'set'> & {
  capacity: ReturnType<typeof previewNodeCapacity>;
}) {
  const warning = capacity?.cpuShortfall;
  return <section className="node-capacity-preview" aria-label={t('ui.3f5a228d7f39')}>
    <div className="node-capacity-result" aria-live="polite">
      <div className="node-side-heading">
        <h3>{dirty ? t('ui.60320b58a2f1') : t('ui.ce0106333bfa')}</h3>
        {dirty && capacity && host.maxSessions !== capacity.slots &&
          <span>{t('copy.EnvPanel.8860c50e', { p0: host.maxSessions })}</span>}
      </div>
      {capacity ? <>
        <dl className="node-capacity-stats">
          <div><dt>{t('ui.b2daabc8bfe9')}</dt><dd>{capacity.slots}</dd></div>
          <div><dt>{t('ui.7475b13d966d')}</dt><dd>{host.activeSessions}</dd></div>
          <div><dt>{t('ui.e12e9dbb8eef')}</dt><dd>{capacity.free}</dd></div>
        </dl>
        {capacity.disabled ? <p>{t('copy.NodeManagement.674be55c', { p0: capacity.capacity })}</p>
          : hostState(host, now) !== 'online' ? <p>{t('ui.3a3dc00b7274')}</p>
          : !emulatorAvailable(host, now) ? <p>{t('nodes.settings.providerDown')}</p>
          : capacity.free > 0 && cpu?.used ? <p>{t('cpu.free', { used: cpu.used, free: cpu.free })}</p> : null}
        {!capacity.disabled && capacity.slots < host.activeSessions && <p>{t('ui.e917b5455771')}</p>}
        {capacity.dynamic && <p>{t('copy.NodeManagement.467daa98', { p0: capacity.limit.join(', ') })}</p>}
        {warning && <div className="node-cpu-warning">
          <Icon name="alert" size={17} />
          <div>{t('nodes.settings.cpuWarning', { required: warning.required, budget: warning.budget })}
            {warning.perSlot > 0 && <button type="button" className="text-button" disabled={busy}
              onClick={() => set('slotCpu', warning.perSlot)}>{t('nodes.settings.fitCpu', { cpu: warning.perSlot })}</button>}
          </div>
        </div>}
      </> : <p>{t('ui.7ee78b3580de')}</p>}
    </div>
    {capacity && (cpu || capacity.dynamic) && <details className="node-capacity-details">
      <summary>{t('ui.98b4eedc5eb2')}</summary>
      {cpu && <p id="node-cpu-limit">{cpuCapacityLabel(cpu)}</p>}
      {!capacity.dynamic && cpu && <p>{t('nodes.settings.profileCpu')}</p>}
      {capacity.dynamic && <dl>
        <div><dt>{t('ui.64de5bc5d912')}</dt><dd>{t('copy.NodeManagement.949e8e40', { p0: capacity.cpuBudget, p1: capacity.cpuSlots })}</dd></div>
        <div><dt>{t('ui.be4c791fb09c')}</dt><dd>{t('copy.NodeManagement.5b0ff58e', { p0: (capacity.memoryBudgetMb / 1024).toLocaleString(getLocale(), { maximumFractionDigits: 2 }), p1: capacity.memorySlots })}</dd></div>
      </dl>}
    </details>}
    {capacity && !host.policySupported && <p className="node-field-note">{t('copy.NodeManagement.7f38fc35', { p0: Math.min(host.reportedSlots, host.slotCap ?? host.reportedSlots) })}</p>}
  </section>;
}

export function NodeSlotSettings(props: Props) {
  const { host, profiles, form, cpu, maxSlotCpu, now, busy, set } = props;
  const dynamic = form.slotMode === 'dynamic';
  const limit = nodeSlotLimit(host, dynamic);
  const capacity = previewNodeCapacity(host, form, now);
  const incompatible = capacity ? profilesExceedingSlot(profiles, Math.min(form.slotCpu, maxSlotCpu), form.slotMemoryMb) : [];
  // Legacy limits can stay in place during unrelated edits.
  const ceiling = form.slotCpu === host.slotCpu ? Math.max(maxSlotCpu, host.slotCpu) : maxSlotCpu;
  return <>
    <section className="node-settings-section" aria-labelledby="node-slots-title">
      <h3 id="node-slots-title">{t('ui.78df45cee088')}</h3>
      <div className="node-slot-mode" role="group" aria-label={t('ui.78df45cee088')}>
        <label className={form.slotMode === 'manual' ? 'selected' : ''}>
          <input type="radio" name="slotMode" checked={form.slotMode === 'manual'} onChange={() => set('slotMode', 'manual')} disabled={busy} />
          <span><strong>{t('ui.3e17d77fcc6d')}</strong><small>{t('ui.165e38e377e3')}</small></span>
        </label>
        <label className={form.slotMode === 'dynamic' ? 'selected' : ''}>
          <input type="radio" name="slotMode" checked={form.slotMode === 'dynamic'} onChange={() => set('slotMode', 'dynamic')} disabled={!host.policySupported || busy} />
          <span><strong>{t('ui.353cf589e95b')}</strong><small>{host.policySupported ? t('ui.9a0e888cf6ed') : t('ui.3306b4a11546')}</small></span>
        </label>
      </div>
      <div className="node-limit-grid">
        <div className="node-field node-manual-slots">
          <label htmlFor="node-manual-slots">{t('ui.0afb107fad6c')}</label>
          {dynamic ? <output id="node-manual-slots" htmlFor="node-slot-cpu node-slot-memory">{capacity?.capacity ?? '—'}</output> :
            <input id="node-manual-slots" type="number" min={0} max={limit} aria-describedby="node-slot-range"
              value={Number.isFinite(form.manualSlots) ? form.manualSlots : ''} required disabled={busy}
              onChange={event => set('manualSlots', event.target.valueAsNumber)} />}
          <p id="node-slot-range" className="node-field-note">0 – {limit}</p>
        </div>
        <div className="node-field">
          <label htmlFor="node-slot-cpu">{t('ui.4a0adb625a69')}</label>
          <input id="node-slot-cpu" type="number" min={1} max={ceiling}
            aria-describedby={cpu && capacity ? 'node-slot-ceiling node-cpu-limit' : 'node-slot-ceiling'} value={form.slotCpu || ''}
            onChange={event => set('slotCpu', Math.min(maxSlotCpu, event.target.valueAsNumber))}
            required disabled={busy || maxSlotCpu === 0} />
          <p id="node-slot-ceiling" className="node-field-note">{t('cpu.slotLimit', { max: maxSlotCpu })}</p>
        </div>
        <div className="node-field">
          <label htmlFor="node-slot-memory">{t('ui.0560101c6a19')}</label>
          <input id="node-slot-memory" type="number" min={1024} max={65536} step={256}
            value={Number.isFinite(form.slotMemoryMb) ? form.slotMemoryMb : ''} required disabled={busy}
            onChange={event => set('slotMemoryMb', event.target.valueAsNumber)} />
          <p className="node-field-note">{form.slotMemoryMb > 0
            ? t('copy.NodeHealth.9030bbc4', { p0: (form.slotMemoryMb / 1024).toLocaleString(getLocale()) }) : '—'}</p>
        </div>
      </div>
    </section>
    <CapacityPreview {...props} capacity={capacity} />
    {!!incompatible.length ? <details className="node-profile-fit">
      <summary><TranslatedText message="copy.NodeManagement.757095ca" values={{ p0: incompatible.length }} /></summary>
      <ul>{incompatible.map(({ profile, reasons }) => <li key={profile.id}><span>{profile.name}</span><small>{reasons.join(' · ')}</small></li>)}</ul>
    </details> : capacity && profiles.some(profile => profile.enabled !== false) && <p className="node-field-note node-profile-compatible"><Icon name="check" size={15} />{t('ui.8658603e0a79')}</p>}
    {!host.policySupported && <div className="inline-warning">{t('ui.c52da62f79fd')}</div>}
    {host.policyPending && <div className="inline-warning">{t('ui.cdb80d7563b3')}</div>}
  </>;
}
