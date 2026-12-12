import { t, getLocale } from './i18n';
import { Icon } from './icons';
import type { ManagedImage } from './image-management-api';

export type ImageUsage = 'all' | 'unused' | 'used' | 'protected';

export function imageUsage(item: ManagedImage): Exclude<ImageUsage, 'all'> {
  if (item.blockers.length) return 'protected';
  return item.uses.length ? 'used' : 'unused';
}

export function ImageInventorySummary({ items, usage, onFilter, formatBytes }: {
  items: ManagedImage[]; usage: ImageUsage; onFilter: (value: ImageUsage) => void; formatBytes: (value: number) => string;
}) {
  const unused = items.filter(item => imageUsage(item) === 'unused');
  const protectedCount = items.filter(item => imageUsage(item) === 'protected').length;
  const usedCount = items.length - protectedCount - unused.length;
  const count = new Intl.NumberFormat(getLocale()).format;
  return <div className="image-inventory-summary" aria-label={t('images.summary.label')}>
    <div className="image-summary-item" title={t('images.sizeNote')}><Icon name="layers" size={14}/>
      <span>{t('images.summary.count', { p0: count(items.length) })}</span>
      <span>{t('images.size')}: <strong>{formatBytes(items.reduce((total, item) => total + item.sizeBytes, 0))}</strong></span>
    </div>
    <button type="button" className="image-summary-item" aria-pressed={usage === 'used'} onClick={() => onFilter(usage === 'used' ? 'all' : 'used')}>
      <span>{t('images.inUse')}: <strong>{count(usedCount)}</strong></span>
    </button>
    <button type="button" className="image-summary-item" aria-pressed={usage === 'unused'} onClick={() => onFilter(usage === 'unused' ? 'all' : 'unused')}>
      <span>{t('images.filter.unused')}: <strong>{count(unused.length)}</strong></span>
      <span className="image-summary-hint">{formatBytes(unused.reduce((total, item) => total + item.sizeBytes, 0))}</span>
    </button>
    <button type="button" className="image-summary-item" title={t('images.summary.protectedHint')} aria-pressed={usage === 'protected'} onClick={() => onFilter(usage === 'protected' ? 'all' : 'protected')}>
      <Icon name="shield" size={13}/><span>{t('images.filter.protected')}: <strong>{count(protectedCount)}</strong></span>
    </button>
  </div>;
}
