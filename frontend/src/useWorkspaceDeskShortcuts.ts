import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

function hasVisibleOverlay() {
  return Array.from(document.querySelectorAll('dialog[open], [popover]:popover-open, [aria-modal=true]'))
    .some(element => element.getClientRects().length > 0);
}

export function useWorkspaceDeskShortcuts(active: boolean, viewport: RefObject<HTMLDivElement | null>,
  trigger: RefObject<HTMLButtonElement | null>, overview: boolean, setOverview: (open: boolean) => void, leave: () => void) {
  const wasActive = useRef(false);
  useLayoutEffect(() => {
    if (active) viewport.current?.focus({ preventScroll: true });
    else if (wasActive.current) trigger.current?.focus({ preventScroll: true });
    wasActive.current = active;
  }, [active, viewport, trigger]);

  useEffect(() => {
    if (!active) { setOverview(false); return; }
    const overviewShortcut = (event: KeyboardEvent) => {
      if (event.code !== 'KeyW' || !event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey ||
        event.defaultPrevented || event.isComposing || event.repeat || document.fullscreenElement ||
        viewport.current?.matches('[data-window-drag],[data-panning],[data-tab-drag]')) return;
      if (!overview && (hasVisibleOverlay() || (event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable=false])')))) return;
      event.preventDefault();
      event.stopPropagation();
      setOverview(!overview);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat ||
        document.fullscreenElement || hasVisibleOverlay()) return;
      event.preventDefault();
      leave();
    };
    document.addEventListener('keydown', overviewShortcut, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', overviewShortcut, true);
      document.removeEventListener('keydown', escape);
    };
  }, [active, leave, overview, setOverview, viewport]);
}
