import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons';
import { t } from '../i18n';

export function TrafficPopover({ label, icon, open, onOpenChange, children }: {
  label: string; icon: IconName; open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popover = panel.current, button = trigger.current;
    if (!popover || !button) return;
    if (!open) { if (popover.matches(':popover-open')) popover.hidePopover(); return; }
    const place = () => {
      const rect = button.getBoundingClientRect(), width = Math.min(360, window.innerWidth - 24);
      popover.style.width = width + 'px';
      popover.style.left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12)) + 'px';
      const gap = 6, margin = 12;
      const below = window.innerHeight - rect.bottom - gap - margin;
      const above = rect.top - gap - margin;
      const openAbove = popover.scrollHeight > below && above > below;
      popover.style.maxHeight = Math.max(0, openAbove ? above : below) + 'px';
      popover.style.top = openAbove ? 'auto' : Math.max(margin, rect.bottom + gap) + 'px';
      popover.style.bottom = openAbove ? Math.max(margin, window.innerHeight - rect.top + gap) + 'px' : 'auto';
    };
    popover.showPopover(); place();
    popover.querySelector<HTMLElement>('[data-autofocus]')?.focus({ preventScroll: true });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);
  useEffect(() => {
    const popover = panel.current;
    const changed = (event: Event) => { if ((event as ToggleEvent).newState === 'closed') onOpenChange(false); };
    popover?.addEventListener('toggle', changed);
    return () => popover?.removeEventListener('toggle', changed);
  }, [onOpenChange]);
  return <>
    <button ref={trigger} className="traffic-control traffic-popover-trigger" type="button" aria-label={label}
      title={label} aria-expanded={open} aria-controls={id} onClick={() => onOpenChange(!open)}>
      <Icon name={icon} size={16}/><span>{label}</span>
    </button>
    <div ref={panel} id={id} popover="auto" role="dialog" aria-label={label} className="traffic-popover" onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onOpenChange(false); trigger.current?.focus(); }
    }}>
      <header><strong>{label}</strong><button type="button" className="traffic-popover-close" aria-label={t('ui.a7a4033657e8')}
        onClick={() => { onOpenChange(false); trigger.current?.focus(); }}><Icon name="close" size={16}/></button></header>
      {children}
    </div>
  </>;
}
