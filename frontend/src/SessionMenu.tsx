import { useId, type ReactNode } from 'react';
import { ActivityIndicator } from './ActivityIndicator';
import { Icon, type IconName } from './icons';

// The Desk clips and transforms windows. Keep menus in the browser's top layer
// and use the rendered trigger bounds even when the canvas is zoomed.
export function anchorSessionPanel(panel: HTMLElement | null) {
  const anchor = panel?.previousElementSibling;
  if (!panel || !(anchor instanceof HTMLElement)) return;
  const place = () => {
    if (!panel.matches(':popover-open')) return;
    const box = anchor.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const scale = bounds.width / panel.offsetWidth || 1;
    const left = getComputedStyle(anchor).direction === 'rtl' ? box.left : box.right - bounds.width;
    const below = box.bottom + 6;
    const top = below + bounds.height > innerHeight - 8 && box.top > bounds.height + 14
      ? box.top - bounds.height - 6 : below;
    panel.style.left = Math.max(8, Math.min(left, innerWidth - bounds.width - 8)) / scale + 'px';
    panel.style.top = Math.max(8, Math.min(top, innerHeight - bounds.height - 8)) / scale + 'px';
  };
  const observer = new ResizeObserver(place);
  const stop = () => {
    observer.disconnect();
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
  };
  const sync = () => {
    if (!panel.matches(':popover-open')) return stop();
    place();
    observer.observe(panel);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
  };
  panel.addEventListener('toggle', sync);
  if (panel.popover === 'manual') panel.showPopover();
  sync();
  return () => { panel.removeEventListener('toggle', sync); stop(); };
}

export function SessionMenu({ label, className, children, icon = 'chevronDown', text, closeOnSelect = true, media }: {
  label: string; className: string; children: ReactNode; icon?: IconName; text?: string; closeOnSelect?: boolean;
  media?: { status: string; title: string };
}) {
  const id = useId();
  return <>
    <button className={className} type="button" aria-label={label} title={media?.title ?? label} popoverTarget={id}
      data-media={media && 'video'} data-state={media?.status}>
      {media?.status === 'connecting' && <ActivityIndicator/>}{text && <span>{text}</span>}<Icon name={icon} size={icon === 'more' ? 18 : 15}/>
    </button>
    <div id={id} className="session-menu" popover="auto" ref={anchorSessionPanel}
      onToggle={event => {
        if (event.newState === 'open') event.currentTarget.querySelector<HTMLElement>('button:not(:disabled), select')?.focus({ preventScroll: true });
      }}
      onClick={event => {
        const button = (event.target as Element).closest('button');
        if (button && (closeOnSelect || button.hasAttribute('data-close-menu'))) event.currentTarget.hidePopover();
      }}>{children}</div>
  </>;
}
