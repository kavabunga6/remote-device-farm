import { useLayoutEffect, useRef, type RefObject } from 'react';

// A top-layer list stays aligned with its input inside a scrolling modal.
export function useInputPopup(input: RefObject<HTMLInputElement | null>, open: boolean) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const field = input.current, menu = popup.current;
    if (!open || !field || !menu) return;
    const container = field.closest('[data-popup-boundary]') ?? field.closest('fieldset');
    const viewport = window.visualViewport;
    const place = (event?: Event) => {
      if (event?.target === menu) return;
      const rect = field.getBoundingClientRect();
      const bounds = container?.getBoundingClientRect();
      if (bounds && (rect.bottom <= bounds.top || rect.top >= bounds.bottom)) {
        field.blur();
        return;
      }
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      // Leave both the dialog header and its save actions accessible.
      const above = rect.top - Math.max(top, bounds?.top ?? top) - 16;
      const below = Math.min(bottom, bounds?.bottom ?? bottom) - rect.bottom - 16;
      const flip = below < 220 && above > below;
      menu.style.width = rect.width + 'px';
      menu.style.left = rect.left + 'px';
      menu.style.maxHeight = Math.max(0, Math.min(360, flip ? above : below)) + 'px';
      menu.style.top = flip ? 'auto' : rect.bottom + 6 + 'px';
      menu.style.bottom = flip ? window.innerHeight - rect.top + 6 + 'px' : 'auto';
    };
    menu.showPopover?.();
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
      menu.hidePopover?.();
    };
  }, [input, open]);
  return popup;
}
