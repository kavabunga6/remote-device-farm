import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from './icons';
import { getLanguage, t } from './i18n';
import { imageManagementApi, type RegistryInventory } from './image-management-api';
import { useAccess } from './permissions';
import { matchingImages, profileImageChoices, profileImageLimit } from './registry-images';
import { useInputPopup } from './useInputPopup';
import './ProfileImageField.css';

type FieldProps = { value: string; onChange: (value: string) => void; disabled: boolean };

export function ProfileImageField(props: FieldProps) {
  const can = useAccess();
  if (!can('images.view')) {
    return <label><span>{t('ui.157705d4fc52')}</span>
      <input value={props.value} onChange={event => props.onChange(event.target.value)} disabled={props.disabled}
        placeholder={t('ui.ded7b85fb193')} maxLength={profileImageLimit} spellCheck={false} required />
    </label>;
  }
  return <RegistryImageField {...props} />;
}

function useRegistryImages(open: boolean) {
  const [inventory, setInventory] = useState<RegistryInventory | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || inventory) return;
    const controller = new AbortController();
    setFailed(false);
    void imageManagementApi.registry(controller.signal).then(result => {
      if (!controller.signal.aborted) setInventory(result);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [open, inventory]);
  const language = getLanguage();
  const choices = useMemo(() => inventory ? profileImageChoices(inventory) : [], [inventory, language]);
  return { inventory, choices, failed };
}

function RegistryImageField({ value, onChange, disabled }: FieldProps) {
  const id = useId();
  const listId = id + '-images';
  const input = useRef<HTMLInputElement>(null);
  // A reopened field always offers all builds, even if it already contains a pinned address.
  const [filter, setFilter] = useState<string | null>(null);
  const [active, setActive] = useState(-1);
  const open = filter !== null && !disabled;
  const { inventory, choices, failed } = useRegistryImages(open);
  const items = useMemo(() => filter ? matchingImages(choices, filter) : choices, [choices, filter]);
  const activeId = open && items[active] ? listId + '-' + active : undefined;
  const popup = useInputPopup(input, open);
  const show = (query: string | null) => { setFilter(query); setActive(-1); };
  const select = (reference: string) => {
    onChange(reference);
    show(null);
    input.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
    else if (popup.current) popup.current.scrollTop = 0;
  }, [activeId, filter, popup]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      show(null);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) setFilter('');
      if (!items.length) return;
      const last = items.length - 1;
      if (event.key === 'ArrowDown') setActive(active < last ? active + 1 : 0);
      else setActive(active > 0 ? active - 1 : last);
    } else if (event.key === 'Enter' && open) {
      // A search term may itself be a valid Docker name. Never submit while choosing.
      event.preventDefault();
      if (activeId) select(items[active].reference);
      else if (inventory || failed) show(null);
    }
  };

  const status = failed ? t('profiles.registryUnavailable') : !inventory ? t('ui.db491ef5033f')
    : !inventory.supported ? t('profiles.registryExternal') : !choices.length ? t('images.empty')
    : !items.length ? t('profiles.registryNoMatch') : null;

  return <div className="profile-image-field">
    <label htmlFor={id}>{t('ui.157705d4fc52')}</label>
    <div className="profile-image-input">
      <input id={id} ref={input} role="combobox" aria-autocomplete="list" aria-expanded={open}
        aria-controls={open ? listId : undefined} aria-activedescendant={activeId}
        autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={disabled}
        placeholder={t('profiles.registryPlaceholder')} maxLength={profileImageLimit} required
        value={value} title={value || undefined} onFocus={() => show('')} onClick={() => { if (!open) show(''); }}
        onChange={event => { onChange(event.target.value); show(event.target.value); }}
        onKeyDown={onKeyDown} onBlur={() => show(null)} />
      <button type="button" className="profile-image-toggle" tabIndex={-1} disabled={disabled}
        aria-label={t('profiles.registryImages')} aria-expanded={open} aria-haspopup="listbox"
        aria-controls={open ? listId : undefined} onMouseDown={event => event.preventDefault()}
        onClick={() => { input.current?.focus({ preventScroll: true }); show(open ? null : ''); }}>
        <Icon name="chevronDown" size={16} />
      </button>
    </div>
    {open && <div className="profile-image-popup" ref={popup} popover="manual" onMouseDown={event => event.preventDefault()}>
      {inventory?.repository && <div className="profile-image-source">
        <Icon name="layers" size={15} />
        <span aria-live="polite" aria-atomic="true">{t('images.tab.registry')} ({items.length})</span>
        <bdi dir="ltr" title={inventory.repository}>{inventory.repository}</bdi>
      </div>}
      {status && <div className="profile-image-status" role="status">{status}</div>}
      <div id={listId} role="listbox" aria-label={t('profiles.registryImages')}>
        {items.map((item, index) => <div key={item.digest} id={listId + '-' + index} role="option"
          aria-selected={value === item.reference} data-active={index === active} title={item.reference}
          onClick={() => select(item.reference)}>
          <div className="profile-image-title"><strong>{item.name}</strong>
            {item.current && <span>{t('images.latest')}</span>}
          </div>
          {item.metadata && <div className="profile-image-metadata">{item.metadata}</div>}
          <div className="profile-image-version" dir="ltr">
            {item.tag && item.tag !== item.name && <bdi>{item.tag}</bdi>}
            <code>{item.digest.slice(0, 19)}…</code>
          </div>
        </div>)}
      </div>
    </div>}
  </div>;
}
