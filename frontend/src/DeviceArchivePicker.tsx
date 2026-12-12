import { useEffect, useRef } from 'react';
import { Icon } from './icons';
import { t } from './i18n';

export const MAX_ARCHIVE_BYTES = 256 * 1024 ** 2;

export function DeviceArchivePicker({ label, file, disabled, onChange }: {
  label: string; file: File | null; disabled: boolean; onChange: (file: File | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!file && input.current) input.current.value = '';
  }, [file]);
  return <label className="device-archive-picker" title={file?.name}>
    <Icon name="upload" size={16}/>
    <span dir="auto">{file?.name || t('ios.chooseArchive')}</span>
    <input ref={input} aria-label={label} type="file" accept=".zip,application/zip" disabled={disabled}
      onChange={event => onChange(event.target.files?.[0] ?? null)}/>
  </label>;
}
