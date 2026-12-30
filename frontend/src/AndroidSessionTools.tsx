import type { ReactNode } from 'react';
import type { DeviceSession, User } from './api';
import type { AndroidToolId } from './android-session-tools';
import { can } from './permissions';
import { DevicePaneDivider } from './DeviceFrame';
import { SessionConsolePanel } from './SessionConsolePanel';
import type { useSessionConsole } from './useSessionConsole';
import type { useSessionWorkspace } from './useSessionWorkspace';
import type { useWorkspaceToolWindows } from './WorkspaceToolTabs';
import { SessionToolPanel, LogcatPanel, DeviceInfoPanel, EnvPanel, NetworkPanel, PerformancePanel, WebViewsPanel, AppsPanel } from './tools/SessionToolPanels';

type Props = {
  tools: ReturnType<typeof useWorkspaceToolWindows>;
  workspace: ReturnType<typeof useSessionWorkspace>;
  session: DeviceSession;
  user: User;
  sessionConsole: ReturnType<typeof useSessionConsole>;
  uploading: boolean;
  chooseDeviceFiles: (apkOnly?: boolean) => void;
  canReadEnvironment: boolean;
  nativeTouches: boolean;
  onShowTouchesChange: (enabled: boolean) => void;
  onOpenProxy?: () => void;
  proxyDialogOpen: boolean;
  onOpenApps: () => void;
  onOpenAdb: () => void;
};

export function AndroidSessionTools({ tools, workspace, session, user, sessionConsole, uploading, chooseDeviceFiles,
  canReadEnvironment, nativeTouches, onShowTouchesChange, onOpenProxy, proxyDialogOpen, onOpenApps, onOpenAdb }: Props) {
  const { deskActive, activeWorkspaceMode, changeWorkspaceMode, consoleHeight, consoleResized, consoleHeightResized,
    resetConsoleSize } = workspace;
  const toolActive = tools.active;
  const isRunning = session.status === 'running';
  const sessionId = session.id;
  const snapshots = session.snapshots === true && !session.recovering && session.ownerId === user.id &&
    can(user, 'sessions.view') && can(user, 'sessions.control') && can(user, 'sessions.create');
  function renderTool(id: AndroidToolId, body: ReactNode) {
    return tools.render(id, id === 'console' ? body : <SessionToolPanel id={id} active={toolActive(id)}>{body}</SessionToolPanel>);
  }
  return <>
    {renderTool('console', <SessionConsolePanel console={sessionConsole} active={toolActive('console')} running={isRunning}
      height={consoleHeight} resized={consoleResized || consoleHeightResized} onResetSize={resetConsoleSize}
      heightHandle={!deskActive && <DevicePaneDivider workspace={workspace} dimension="height"/>}
      canUpload={can(user, 'sessions.files')} canUseAdb={can(user, 'sessions.adb')} uploading={uploading}
      onChooseFiles={chooseDeviceFiles}
      onOpenApps={onOpenApps}
      onOpenAdb={onOpenAdb} />)}
    {renderTool('logs', <LogcatPanel panelId="tool-panel-logs" sessionId={sessionId} active={toolActive('logs')} running={isRunning} />)}
    {renderTool('info', <DeviceInfoPanel snapshots={snapshots} panelId="tool-panel-info" sessionId={sessionId} active={toolActive('info')} running={isRunning} />)}
    {renderTool('env', <EnvPanel proxyOnly={session.launchOptions?.proxyOnly} onOpenProxy={onOpenProxy} proxyDialogOpen={proxyDialogOpen}
      proxyState={session.proxyStatusKnown === false || session.networkEnabled == null ? 'unknown' : session.networkEnabled ? 'enabled' : 'disabled'}
      panelId="tool-panel-env" sessionId={sessionId} active={toolActive('env')} running={canReadEnvironment} readForViewer={canReadEnvironment} onShowTouchesChange={onShowTouchesChange} nativeTouches={nativeTouches} />)}
    {renderTool('traffic', <NetworkPanel sessionId={sessionId} active={toolActive('traffic')} running={isRunning} canExport={can(user, 'sessions.files')} onExpand={!deskActive && activeWorkspaceMode !== 'tools' ? () => changeWorkspaceMode('tools') : undefined} />)}
    {renderTool('webviews', <WebViewsPanel sessionId={sessionId} active={toolActive('webviews')} running={isRunning} />)}
    {renderTool('performance', <PerformancePanel key={sessionId} sessionId={sessionId}
      active={toolActive('performance')} running={isRunning}
      ended={session.status === 'stopped' || session.status === 'error'} />)}
    {renderTool('apps', <AppsPanel panelId="tool-panel-apps" sessionId={sessionId} active={toolActive('apps')} running={isRunning} />)}
  </>;
}
