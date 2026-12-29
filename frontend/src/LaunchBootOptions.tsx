import { Icon } from './icons';
import { t } from './i18n';
import type { LaunchDraft } from './launch-options';

type BootFeature = 'quickBoot' | 'snapshots';

export function LaunchBootOptions({ draft, busy, conflict, proxyOnly, unavailable, manualAllowed, onChange }: {
  draft: LaunchDraft;
  busy: boolean;
  conflict: boolean;
  proxyOnly: boolean;
  unavailable: boolean;
  manualAllowed: boolean;
  onChange: (key: BootFeature, enabled: boolean) => void;
}) {
  const hint = proxyOnly ? t('androidProxy.conflict') : conflict ? t('boot.conflict') : unavailable ? t('boot.unavailable') : '';
  return <details className="create-setting-group create-boot-section create-disclosure">
    <summary>{t('boot.title')}<Icon name="arrowDown" size={16}/></summary>
    <div className="create-settings-section">
      {(['quickBoot', 'snapshots'] as const).map(key => {
        if (key === 'snapshots' && !manualAllowed) return null;
        const label = key === 'quickBoot' ? t('boot.quick') : t('boot.snapshots');
        const id = 'create-' + key + '-hint';
        return <label key={key} className="create-gpu-switch">
          <input type="checkbox" role="switch" name={key} aria-label={label}
            aria-describedby={hint ? id + ' create-boot-warning' : id}
            checked={draft[key] === true} disabled={busy || (Boolean(hint) && !draft[key])}
            onChange={event => onChange(key, event.target.checked)} />
          <span><strong>{label}</strong>
            <small id={id}>{key === 'quickBoot' ? t('boot.quickHint') : t('boot.snapshotsHint')}</small>
          </span>
        </label>;
      })}
      {hint && <small id="create-boot-warning" className="create-field-hint">{hint}</small>}
    </div>
  </details>;
}
