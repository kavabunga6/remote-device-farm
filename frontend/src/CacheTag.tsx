import { retainedCacheReferences } from '../../shared/image-cache-references.mjs';
import { t } from './i18n';
import type { ManagedImage } from './image-management-api';
import { imageDisplay } from './registry-images';

export type TagAction = { open: (tag: string) => void; disabled: boolean };

export function CacheTag({ name, action }: { name: string; action?: TagAction }) {
  return <div className="image-cache-tag">
    <code dir="ltr">{name}</code>
    {action && <button type="button" className="button danger-outline" disabled={action.disabled}
      aria-label={t('images.tag.remove') + ' · ' + name} onClick={() => action.open(name)}>
      {t('images.tag.remove')}
    </button>}
  </div>;
}

export function CacheTagPreview({ item, tag }: { item: ManagedImage; tag: string }) {
  const remaining = retainedCacheReferences(item, tag);
  return <div className="image-tag-preview">
    <strong>{imageDisplay(item).name}</strong>
    <code dir="ltr">{item.id}</code>
    <code className="image-tag-target" dir="ltr">{tag}</code>
    {remaining.length ? <>
      <p>{t('images.tag.keep')}</p>
      {remaining.map(name => <code key={name} dir="ltr">{name}</code>)}
    </> : <p className="image-tag-warning">{t('images.tag.last')}</p>}
  </div>;
}
