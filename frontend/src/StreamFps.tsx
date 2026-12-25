import { t } from './i18n';
import './StreamFps.css';

export function StreamFps({ value }: { value: number | null }) {
  const fps = value ?? '—';
  return <span className="stream-fps" title={t('ui.77986dd22b95')}>
    <span className="sr-only">{t('copy.SessionMediaStatus.b2a995a0', { p0: fps })}</span>
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none">
      <path d="M2 13v-2m4 2V8m4 5V5m4 8V2"/>
    </svg>
    <span aria-hidden="true" dir="ltr">{fps} {t('technical.fps')}</span>
  </span>;
}
