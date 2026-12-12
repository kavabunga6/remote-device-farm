import { useCallback, useState } from 'react';

type LayoutMode = 'split' | 'desk';
export type WorkspaceMode = LayoutMode | 'screen' | 'tools';

function layoutMode(saved: string | null): LayoutMode | undefined {
  if (saved === 'split' || saved === 'float' || saved === 'dock') return 'split';
  if (saved === 'desk') return 'desk';
}

function readDefaultMode(key: string): LayoutMode | undefined {
  try {
    return layoutMode(window.localStorage.getItem(key));
  } catch { /* Storage may be unavailable. */ }
  return undefined;
}

function readSessionMode(key: string): WorkspaceMode | undefined {
  try {
    const saved = window.sessionStorage.getItem(key);
    return saved === 'screen' || saved === 'tools' ? saved : layoutMode(saved);
  } catch { /* Storage may be unavailable. */ }
  return undefined;
}

export function useSessionWorkspaceMode({ userId, sessionId, shared = false, isPreparing = false }: {
  userId: string; sessionId: string; shared?: boolean; isPreparing?: boolean;
}) {
  const defaultModeKey = 'rdf-session-default-view:' + userId;
  const sessionModeKey = `rdf-session-view:${encodeURIComponent(userId)}:${encodeURIComponent(sessionId)}`;
  const [defaultWorkspaceMode, setDefaultWorkspaceMode] = useState(() => readDefaultMode(defaultModeKey));
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>(() => readSessionMode(sessionModeKey) ?? defaultWorkspaceMode ?? 'split');
  const changeWorkspaceMode = useCallback((mode: WorkspaceMode) => {
    if (shared) return;
    setWorkspaceMode(mode);
    try { window.sessionStorage.setItem(sessionModeKey, mode); } catch { /* Storage may be unavailable. */ }
  }, [sessionModeKey, shared]);
  const activeWorkspaceMode = shared ? 'split' : workspaceMode;
  const deskActive = activeWorkspaceMode === 'desk' && !isPreparing;
  const defaultView = activeWorkspaceMode === defaultWorkspaceMode;
  const canSaveDefaultLayout = !shared && (activeWorkspaceMode === 'split' || activeWorkspaceMode === 'desk');
  const saveDefaultWorkspaceMode = () => {
    if (!canSaveDefaultLayout) return;
    const next = defaultView ? undefined : activeWorkspaceMode;
    setDefaultWorkspaceMode(next);
    try {
      if (next) window.localStorage.setItem(defaultModeKey, next);
      else window.localStorage.removeItem(defaultModeKey);
    } catch { /* Storage may be unavailable. */ }
  };
  return { activeWorkspaceMode, deskActive, changeWorkspaceMode, defaultView, canSaveDefaultLayout, saveDefaultWorkspaceMode };
}
