import type { RefObject } from 'react';
import { useSessionWorkspaceMode } from './useSessionWorkspaceMode';
import { useWorkspaceMeasurements } from './useWorkspaceMeasurements';
import { useSessionPaneResize } from './useSessionPaneResize';

type Options = {
  size: { width: number; height: number };
  horizontalControls: boolean;
  toolTab: string;
  isPreparing: boolean;
  shared: boolean;
  userId: string;
  sessionId: string;
  terminalOutputRef?: RefObject<HTMLDivElement | null>;
};

export function useSessionWorkspace(options: Options) {
  const mode = useSessionWorkspaceMode(options);
  const measurements = useWorkspaceMeasurements({ ...options, activeWorkspaceMode: mode.activeWorkspaceMode });
  const resize = useSessionPaneResize({ ...options, measurements, landscape: options.size.width > options.size.height, mode: mode.activeWorkspaceMode });
  const { workspaceRef, screenRef, viewerWidth, displayScale } = measurements;
  return { ...mode, ...resize, workspaceRef, screenRef, viewerWidth, displayScale };
}
