import { useId } from 'react';
import { t } from './i18n';

export const validSnapshotName = (value: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(value);

export function SnapshotName({ value, disabled, onChange }: {
  value: string; disabled: boolean; onChange: (value: string) => void;
}) {
  const hint = useId();
  return <label className="snapshot-name">
    <span>{t('boot.name')}</span>
    <input dir="ltr" spellCheck={false} autoComplete="off" disabled={disabled}
      value={value} onChange={event => onChange(event.target.value)} aria-invalid={Boolean(value) && !validSnapshotName(value)}
      aria-describedby={hint} />
    <small id={hint}>{t('boot.nameHint')}</small>
  </label>;
}
