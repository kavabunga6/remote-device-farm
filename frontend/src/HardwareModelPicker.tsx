import type { Profile } from './api';
import { t } from './i18n';
import './ProfilePicker.css';

export function HardwareModelPicker({ profile, value, disabled, onChange }: {
  profile?: Profile; value?: string; disabled?: boolean; onChange: (model: string | undefined) => void;
}) {
  const models = profile?.hardwareModels ?? [];
  if (!models.length && !value) return null;
  const fallback = [t('hardware.default'), profile?.resolution?.replace('x', '×')].filter(Boolean).join(' · ');
  return <label className="create-device-field hardware-model-picker">
    <span>{t('ui.805268e3ed0d')}</span>
    <select name="model" value={value ?? ''} disabled={disabled} onChange={event => onChange(event.target.value || undefined)}>
      <option value="">{fallback}</option>
      {value && !models.some(model => model.id === value) && <option value={value} disabled>{t('hardware.incompatible')}</option>}
      {models.map(model => <option key={model.id} value={model.id} dir="ltr">
        {[model.id.replace(/^phone-/, '').toUpperCase(), model.resolution.replace('x', '×'), model.density + ' DPI'].join(' · ')}
      </option>)}
    </select>
  </label>;
}
