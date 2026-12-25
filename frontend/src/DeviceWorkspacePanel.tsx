import type { HTMLAttributes, ReactNode } from 'react';
import { DeviceControlRail, type useDeviceControlsPosition } from './DeviceControls';
import { DeviceScreenStage } from './DeviceScreenStage';
import { StreamFps } from './StreamFps';
import { bindHorizontalWheel } from './horizontal-wheel';
import { getDirection } from './i18n';
import type { useSessionWorkspace } from './useSessionWorkspace';

export type DevicePanelModel = {
  workspace: ReturnType<typeof useSessionWorkspace>;
  placement: ReturnType<typeof useDeviceControlsPosition>;
  platform: string;
  size: { width: number; height: number };
  fps: number | null;
  hasFrame: boolean;
  renderControls: (shown: boolean) => ReactNode;
  stageEvents?: HTMLAttributes<HTMLDivElement>;
};

type PanelProps = {
  model: DevicePanelModel;
  userId: string;
  shown: boolean;
  resizable: boolean;
  status: ReactNode;
  move: ReactNode;
  minimize: ReactNode;
  children: ReactNode;
};

/** Keep stream telemetry out of the input surface, including when the rail changes edge. */
export function DeviceWorkspacePanel({ model, userId, shown, resizable, status, move, minimize, children }: PanelProps) {
  const { size, fps, hasFrame, platform, placement, workspace } = model;
  return <>
    <div className="device-status" dir={getDirection()}>
      {move}
      <div className="device-status-items" ref={bindHorizontalWheel}>
        <span className="device-identity" dir="ltr">
          <span className="device-live-dot" data-live={hasFrame} aria-hidden="true"/>
          <b>{platform}</b>
          {hasFrame && <span className="device-resolution">{size.width} × {size.height}</span>}
        </span>
        {status}
      </div>
      <StreamFps value={hasFrame ? fps : null}/>
      {minimize}
    </div>
    <DeviceControlRail placement={placement}>{model.renderControls(shown)}</DeviceControlRail>
    <DeviceScreenStage workspace={workspace} userId={userId} size={size} resizable={resizable} {...model.stageEvents}>
      {children}
    </DeviceScreenStage>
  </>;
}
