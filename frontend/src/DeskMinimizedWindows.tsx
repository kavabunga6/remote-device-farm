import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Icon, type IconName } from './icons';
import { t } from './i18n';
import type { WorkspaceWindowName } from './useFloatingSessionWorkspace';
import './DeskMinimizedWindows.css';

const MAX_SAVED_LENGTH = 8192;
const MAX_WINDOWS = 64;

export function parseMinimizedWindows(raw: string | null): WorkspaceWindowName[] {
  if (!raw || raw.length > MAX_SAVED_LENGTH) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || value.length > MAX_WINDOWS) return [];
    return [...new Set(value.filter((name): name is WorkspaceWindowName => typeof name === 'string' &&
      (name === 'device' || name === 'tools' || /^widget:[a-z0-9-]{1,64}$/.test(name))))];
  } catch { return []; }
}

function read(key?: string) {
  try { return key ? parseMinimizedWindows(localStorage.getItem(key)) : []; }
  catch { return []; }
}

/** Visibility is separate from placement: minimizing never changes geometry or unmounts a tool. */
export function useDeskMinimizedWindows({ userId, layoutId, active }: { userId: string; layoutId?: string; active: boolean }) {
  const key = layoutId ? `rdf-desk-minimized-v1:${encodeURIComponent(userId)}:${encodeURIComponent(layoutId)}` : undefined;
  const [saved, setSaved] = useState(() => ({ key, names: read(key) }));
  const current = useRef(saved);
  const focusBubble = useRef<WorkspaceWindowName | null>(null);
  useLayoutEffect(() => {
    const next = { key, names: read(key) };
    current.current = next;
    focusBubble.current = null;
    setSaved(next);
  }, [key]);
  useLayoutEffect(() => {
    const name = focusBubble.current;
    focusBubble.current = null;
    if (!active || !name) return;
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-desk-restore]'))
      .find(button => button.dataset.deskRestore === name)?.focus({ preventScroll: true });
  }, [active, saved]);
  const update = useCallback((name: WorkspaceWindowName | null, minimized: boolean) => {
    if (!active) return;
    const names = current.current.key === key ? current.current.names : read(key);
    const nextNames = name === null ? [] : minimized ? [...new Set([...names, name])].slice(-MAX_WINDOWS) : names.filter(value => value !== name);
    const next = { key, names: nextNames };
    focusBubble.current = minimized ? name : null;
    current.current = next;
    setSaved(next);
    if (key) try {
      if (nextNames.length) localStorage.setItem(key, JSON.stringify(nextNames));
      else localStorage.removeItem(key);
    } catch { /* The in-memory workspace remains usable if storage is unavailable. */ }
  }, [active, key]);
  const names = active && saved.key === key ? saved.names : [];
  return {
    isMinimized: (name: WorkspaceWindowName) => names.includes(name),
    minimize: (name: WorkspaceWindowName) => update(name, true),
    restore: (name: WorkspaceWindowName) => update(name, false),
    clear: () => update(null, false),
  };
}

export function DeskWindowMinimize({ name, label, onMinimize }: { name: WorkspaceWindowName; label: string; onMinimize: () => void }) {
  const title = t('session.workspace.minimizeWindow', { name: label });
  return <button type="button" className="desk-window-minimize" data-window-minimize={name}
    title={title} aria-label={title} onClick={event => { event.stopPropagation(); onMinimize(); }}>
    <Icon name="minus" size={16}/>
  </button>;
}

export function DeskMinimizedWindows({ windows, minimized, onRestore }: {
  windows: readonly { name: WorkspaceWindowName; label: string; icon?: IconName }[];
  minimized: ReturnType<typeof useDeskMinimizedWindows>;
  onRestore: (name: WorkspaceWindowName) => void;
}) {
  const shown = windows.filter(({ name }) => minimized.isMinimized(name));
  if (!shown.length) return null;
  return <div className="desk-minimized-windows" role="group" aria-label={t('session.workspace.minimizedWindows')}>
    {shown.map(({ name, label, icon }) => <button key={name} type="button" className="desk-minimized-bubble"
      data-desk-restore={name} aria-label={t('session.workspace.restoreWindow', { name: label })}
      title={t('session.workspace.restoreWindow', { name: label })}
      onClick={() => { flushSync(() => minimized.restore(name)); onRestore(name); }}>
      <Icon name={icon ?? (name === 'device' ? 'monitor' : name === 'tools' ? 'sliders' : 'terminal')} size={16}/>
      <span>{label}</span>
    </button>)}
  </div>;
}
