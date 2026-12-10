import { t } from './i18n';
import './StreamFps.css';

export function StreamFpsToggle({ enabled, onToggle }: { enabled: boolean; onToggle: () => void }) {
  return <button type="button" className="button outline small" aria-pressed={enabled}
    title={t('ui.77986dd22b95')} onClick={onToggle}>{t('browser.stream.fps', { fps: '' }).trim()}</button>;
}

export function StreamFps({ value }: { value: number | null }) {
  return <span className="stream-fps" title={t('ui.77986dd22b95')}>{t('browser.stream.fps', { fps: value ?? '—' })}</span>;
}
