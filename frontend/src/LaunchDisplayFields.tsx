import { ANDROID_DISPLAY_LIMITS, type AndroidDisplay } from '../../shared/android-hardware';
import { Icon } from './icons';
import { t } from './i18n';
import { DISPLAY_FIELDS, displayChanged, type DisplayField, type LaunchDraft } from './launch-options';

type Props = {
  defaults: AndroidDisplay;
  draft: LaunchDraft;
  disabled: boolean;
  invalidField?: keyof LaunchDraft;
  onChange: (field: DisplayField, value: string) => void;
  onReset: () => void;
};

export function LaunchDisplayFields({ defaults, draft, disabled, invalidField, onChange, onReset }: Props) {
  const labels = { width: t('display.width'), height: t('display.height'), dpi: t('display.dpi') };
  return <details className="create-setting-group create-display create-disclosure">
    <summary><span id="create-display-title">{t('ui.c062341615dc')}</span><Icon name="arrowDown" size={16}/></summary>
    <div className="create-settings-section">
      <div className="create-display-fields">
        {DISPLAY_FIELDS.map(field => <label key={field} className="create-field">
          <span>{labels[field]}</span>
          <input type="number" inputMode="numeric" name={field} dir="ltr" {...ANDROID_DISPLAY_LIMITS[field]}
            value={draft[field] ?? defaults[field]} disabled={disabled}
            aria-invalid={invalidField === field} aria-describedby={invalidField === field ? 'create-launch-error' : undefined}
            onChange={event => onChange(field, event.target.value)}/>
        </label>)}
      </div>
      <button type="button" className="text-button create-display-reset"
        disabled={disabled || !displayChanged(defaults, draft)} onClick={onReset}>
        <Icon name="refresh" size={16}/>{t('display.reset')}
      </button>
    </div>
  </details>;
}
