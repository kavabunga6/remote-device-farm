import type { SavedSession } from './sessions-api';
import { getLocale, t } from './i18n';
import { Icon } from './icons';
import { bytes } from './tools/performance-format';

export function storageSize(value?: number) {
  return bytes(value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null);
}

export function SavedSessionUsage({ item, showNames }: { item: SavedSession; showNames: boolean }) {
  const { storage } = item;
  const measured = storage && new Date(storage.measuredAt);
  const named = showNames ? storage?.snapshots ?? [] : [];
  const quick = storage && storage.quickBootBytes > 0;
  const summary = <span className="storage-summary">
    <strong>{t('sessionStorage.used', { size: storageSize(storage?.usedBytes) })}</strong>
    {storage && (storage.snapshotBytes > 0 || item.quickBoot || item.snapshots) &&
      <small>{t('sessionStorage.included', { size: storageSize(storage.snapshotBytes) })}</small>}
  </span>;
  return <>
    {storage && measured && Number.isFinite(measured.getTime()) && <time dateTime={storage.measuredAt}>
      {t('sessionStorage.measured', { time: measured.toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' }) })}
    </time>}
    {storage && (quick || named.length > 0) ? <details className="storage-details">
      <summary>{summary}<Icon name="arrowDown" size={16}/></summary>
      <dl>
        {quick && <div><dt>{t('boot.quick')}</dt><dd>{storageSize(storage.quickBootBytes)}</dd></div>}
        {named.map(({ name, usedBytes }) => <div key={name}>
          <dt><bdi dir="ltr">{name}</bdi></dt><dd>{storageSize(usedBytes)}</dd>
        </div>)}
      </dl>
    </details> : summary}
  </>;
}
