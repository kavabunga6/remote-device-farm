import type { Dispatch, SetStateAction } from 'react';
import { getLocale, t } from './i18n';
import { Icon } from './icons';
import type { ManagedImage } from './image-management-api';
import { imageKey, imageReason, ManagedImageDetails, ManagedImageUsage } from './ManagedImageDetails';

function ImageDate({ value, dateTime }: { value?: string | null; dateTime: (value: string) => string }) {
  if (!value) return <>—</>;
  const parsed = new Date(value);
  return <time dateTime={value} title={dateTime(value)}>
    {parsed.toLocaleDateString(getLocale(), { dateStyle: 'short' })}
    <small>{parsed.toLocaleTimeString(getLocale(), { timeStyle: 'short' })}</small>
  </time>;
}

interface ImageInventoryTableProps {
  items: ManagedImage[];
  registry: boolean;
  canDelete: boolean;
  disabled: boolean;
  limit: number;
  selected: string[];
  setSelected: Dispatch<SetStateAction<string[]>>;
  onDelete: (ids: string[]) => void;
  onCopy: (value: string) => void;
  formatBytes: (value: number) => string;
  formatDate: (value?: string | null) => string;
}

export function ImageInventoryTable({
  items, registry, canDelete, disabled, limit, selected, setSelected, onDelete, onCopy, formatBytes, formatDate,
}: ImageInventoryTableProps) {
  const checked = new Set(selected);
  const selectable = items.filter(item => !item.blockers.length).map(imageKey);
  const visibleChecked = selectable.filter(id => checked.has(id));
  const allChecked = selectable.length > 0 && visibleChecked.length === selectable.length;
  const atLimit = checked.size >= limit;

  function selectVisible(select: boolean) {
    if (select) {
      setSelected([...new Set([...selected, ...selectable])].slice(0, limit));
    } else {
      const visible = new Set(selectable);
      setSelected(selected.filter(id => !visible.has(id)));
    }
  }

  const dateLabel = t(registry ? 'images.created' : 'images.used');
  return <div className="image-table-wrap">
    <table className="image-table image-inventory-table">
      <colgroup>
        {canDelete && <col className="image-select-column" />}
        <col className="image-name-column" /><col className="image-size-column" />
        <col className="image-date-column" /><col className="image-usage-column" />
        {canDelete && <col className="image-action-column" />}
      </colgroup>
      <thead><tr>
        {canDelete && <th scope="col" className="image-select-heading">
          <label className="image-select-all" title={t('images.selectionLimit', { p0: limit })}>
            <input type="checkbox" disabled={disabled || !selectable.length || (atLimit && !visibleChecked.length)}
              checked={allChecked} ref={input => { if (input) input.indeterminate = visibleChecked.length > 0 && !allChecked; }}
              onChange={event => selectVisible(event.target.checked && !atLimit)} />
            <span className="sr-only">{t('images.selectAvailable', { p0: limit })}</span>
          </label>
        </th>}
        <th scope="col" className="image-name-cell">{t('images.image')}</th>
        <th scope="col">{t('images.size')}</th>
        <th scope="col">{dateLabel}</th>
        <th scope="col">{t('images.references')}</th>
        {canDelete && <th scope="col"><span className="sr-only">{t('images.delete')}</span></th>}
      </tr></thead>
      <tbody>{items.map(item => {
        const id = imageKey(item);
        const selectedRow = checked.has(id);
        const protectedRow = item.blockers.length > 0;
        return <tr key={id} className={selectedRow ? 'is-selected' : undefined}>
          {canDelete && <td className="image-select-cell">
            <input type="checkbox" aria-label={t('images.selectImage', { p0: item.package ?? id })}
              disabled={disabled || protectedRow || (atLimit && !selectedRow)} checked={selectedRow}
              onChange={event => setSelected(event.target.checked ? [...selected, id] : selected.filter(key => key !== id))} />
          </td>}
          <td className="image-name-cell"><ManagedImageDetails item={item} onCopy={onCopy} /></td>
          <td className="image-numeric"><span className="image-compact-label">{t('images.size')}</span>{formatBytes(item.sizeBytes)}</td>
          <td className="image-date">
            <span className="image-compact-label">{dateLabel}</span>
            {!registry && !item.lastUsedAt
              ? <div>{t('images.lastUseUnknown')}<small>{t('images.discovered', { p0: formatDate(item.firstSeenAt) })}</small></div>
              : <ImageDate value={registry ? item.createdAt : item.lastUsedAt} dateTime={formatDate} />}
          </td>
          <td className="image-usage-cell"><ManagedImageUsage item={item} /></td>
          {canDelete && <td className="image-action-cell">
            <button type="button" className="icon-button danger-icon" disabled={disabled || protectedRow}
              title={protectedRow ? item.blockers.map(imageReason).join(', ') : t('images.delete')}
              aria-label={t('images.deleteImage', { p0: item.package ?? id })} onClick={() => onDelete([id])}>
              <Icon name={protectedRow ? 'shield' : 'trash'} size={17} />
            </button>
          </td>}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
