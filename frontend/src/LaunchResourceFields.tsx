import type { Profile } from './api';
import { getLocale, t } from './i18n';
import { Icon } from './icons';
import { CONTAINER_OVERHEAD_MB, LAUNCH_RESOURCE_LIMITS as limits, type LaunchDraft } from './launch-options';
import type { LaunchPlan } from './launch-plan';
import { cpuCapacityLabel, emulatorCpu } from './node-capacity';
import { TranslatedText } from './TranslatedText';

type Props = {
  plan: LaunchPlan;
  draft: LaunchDraft;
  selectedProfile?: Profile;
  canConfigureContainer: boolean;
  busy: boolean;
  setLaunchField: (field: keyof LaunchDraft, value: string | null) => void;
};

export function LaunchResourceFields({ plan, draft, selectedProfile, canConfigureContainer, busy, setLaunchField }: Props) {
  const { effectiveProfile, invalidField } = plan;
  const { cpuLimit, nodeCpuLimit, slotLimitHost } = plan.host;
  const capacity = slotLimitHost && emulatorCpu(slotLimitHost);
  return (
    <details className="create-setting-group create-resources-section create-disclosure" open>
      <summary><span id="create-resources-title">{t('ui.eba267d9f828')}</span><Icon name="arrowDown" size={16}/></summary>
      <div className="create-settings-section">
        <p className="create-field-hint" id="create-resources-hint">{t('ui.518763865297')}</p>
        <div className="create-resource-fields">
          <h5>{t('ui.6ee4b2429634')}</h5><h5>{t('ui.b0cedecc718e')}</h5>
          <label className="create-field"><span>{t('ui.6987f2403413')}</span><input type="number" name="guestCores" aria-invalid={invalidField === 'guestCores'} aria-label={t('ui.849635da03ef')} aria-describedby={invalidField === 'guestCores' ? 'create-launch-error' : 'create-resources-hint'} min={limits.guestCores.min} max={Math.min(cpuLimit, effectiveProfile?.cpu ?? limits.guestCores.max)} value={draft.guestCores === null ? '' : draft.guestCores ?? selectedProfile?.guestCores ?? ''} placeholder={t('ui.8dca2f783130')} disabled={busy || !selectedProfile} onChange={event => setLaunchField('guestCores', event.target.value || null)}/></label>
          <label className="create-field"><span>{t('ui.db9a4c7d4c19')}</span>
            <input type="number" name="cpu" aria-invalid={invalidField === 'cpu'} aria-label={t('ui.8ae6d0b53b58')}
              aria-describedby={invalidField === 'cpu' ? 'create-launch-error' : 'create-cpu-limit'}
              min={limits.cpu.min} max={cpuLimit} value={draft.cpu ?? selectedProfile?.cpu ?? ''} disabled={busy || !selectedProfile || cpuLimit === 0}
              onChange={event => setLaunchField('cpu', event.target.valueAsNumber > nodeCpuLimit ? String(cpuLimit) : event.target.value)}/>
          </label>
          <label className="create-field"><span>{t('ui.e5011b9e7ecd')}</span><input type="number" name="guestMemoryMb" aria-invalid={invalidField === 'guestMemoryMb'} aria-label={t('ui.43ec81e4a9a8')} aria-describedby={invalidField === 'guestMemoryMb' ? 'create-launch-error' : 'create-resources-hint'} min={limits.guestMemoryMb.min} max={Math.min(limits.guestMemoryMb.max, (effectiveProfile?.memoryMb ?? limits.memoryMb.max) - CONTAINER_OVERHEAD_MB)} step={1} value={draft.guestMemoryMb === null ? '' : draft.guestMemoryMb ?? selectedProfile?.guestMemoryMb ?? ''} placeholder={t('ui.8dca2f783130')} disabled={busy || !selectedProfile} onChange={event => setLaunchField('guestMemoryMb', event.target.value || null)}/></label>
          <label className="create-field"><span>{t('ui.e5011b9e7ecd')}</span><input type="number" name="memoryMb" aria-invalid={invalidField === 'memoryMb'} aria-label={t('ui.01e4c4609286')} min={limits.memoryMb.min} max={canConfigureContainer ? limits.memoryMb.max : selectedProfile?.memoryMb ?? limits.memoryMb.max} step={1} value={draft.memoryMb ?? selectedProfile?.memoryMb ?? ''} disabled={busy || !selectedProfile} onChange={event => setLaunchField('memoryMb', event.target.value)}/></label>
        </div>
        <p className="create-field-hint" id="create-cpu-limit" aria-live="polite">
          {capacity && cpuCapacityLabel(capacity) + ' '}
          <strong>{t('cpu.limit', { max: cpuLimit })}</strong>
        </p>
        {slotLimitHost && <p className="create-field-hint" id="create-slot-limit">
          <TranslatedText message="launch.slotLimit" values={{
            node: <bdi>{slotLimitHost.name}</bdi>,
            cpu: slotLimitHost.slotCpu.toLocaleString(getLocale()),
            memory: <bdi>{t('copy.profile-metadata.dd02835c', { p0: slotLimitHost.slotMemoryMb.toLocaleString(getLocale()) })}</bdi>,
          }}/>
        </p>}
        <p className="create-field-hint">{t('ui.e902c734b6f5')}{!canConfigureContainer && (' ' + t('ui.2904bb387496'))}</p>
      </div>
    </details>
  );
}
