import { ANDROID_DISPLAY_LIMITS, type AndroidDisplay } from '../../shared/android-hardware';
import { Icon } from './icons';
import { t } from './i18n';
import { DISPLAY_FIELDS, STREAM_MAX_SIZES, displayChanged, streamSizeChanged, type DisplayField, type LaunchDraft } from './launch-options';

type Props = {
  defaults?: AndroidDisplay;
  draft: LaunchDraft;
  disabled: boolean;
  invalidField?: keyof LaunchDraft;
  onChange: (field: DisplayField | 'streamMaxSize', value: string) => void;
  onReset: () => void;
};

export function LaunchDisplayFields({ defaults, draft, disabled, invalidField, onChange, onReset }: Props) {
  const labels = { width: t('display.width'), height: t('display.height'), dpi: t('display.dpi') };
  return <details className="create-setting-group create-display create-disclosure">
    <summary><span id="create-display-title">{t('ui.c062341615dc')}</span><Icon name="arrowDown" size={16}/></summary>
    <div className="create-settings-section">
      {defaults && <div className="create-display-fields">
        {DISPLAY_FIELDS.map(field => <label key={field} className="create-field">
          <span>{labels[field]}</span>
          <input type="number" inputMode="numeric" name={field} dir="ltr" {...ANDROID_DISPLAY_LIMITS[field]}
            value={draft[field] ?? defaults[field]} disabled={disabled}
            aria-invalid={invalidField === field} aria-describedby={invalidField === field ? 'create-launch-error' : undefined}
            onChange={event => onChange(field, event.target.value)}/>
        </label>)}
      </div>}
      <label className="create-field">
        <span id="launch-stream-label">{t('display.streamSize')}</span>
        <select id="launch-stream-size" name="streamMaxSize" value={draft.streamMaxSize ?? ''} disabled={disabled}
          aria-labelledby="launch-stream-label" aria-invalid={invalidField === 'streamMaxSize'}
          aria-describedby={invalidField === 'streamMaxSize' ? 'create-launch-error' : 'launch-stream-hint'}
          onChange={event => onChange('streamMaxSize', event.target.value)}>
          <option value="">{t('ui.8dca2f783130')}</option>
          {STREAM_MAX_SIZES.map(size => <option key={size} value={size}>
            {size === 0 ? t('display.streamNative') : String(size) + t('ui.bc913fd04325')}
          </option>)}
        </select>
        <small id="launch-stream-hint" className="create-field-hint">
          {t('display.streamHint')}{draft.streamMaxSize === '0' && ' ' + t('display.streamNativeLimit')}
        </small>
      </label>
      <button type="button" className="text-button create-display-reset"
        disabled={disabled || (!streamSizeChanged(draft) && !displayChanged(defaults, draft))} onClick={onReset}>
        <Icon name="refresh" size={16}/>{t('display.reset')}
      </button>
    </div>
  </details>;
}
