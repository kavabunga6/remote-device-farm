import type { HTMLAttributes } from 'react';
import { DeviceFrame } from './DeviceFrame';
import type { useSessionWorkspace } from './useSessionWorkspace';

type Props = HTMLAttributes<HTMLDivElement> & {
  workspace: ReturnType<typeof useSessionWorkspace>;
  userId: string;
  size: { width: number; height: number };
  resizable: boolean;
};

export function DeviceScreenStage({ workspace, userId, size, resizable, children, ...events }: Props) {
  return <div {...events} className="viewer-stage" ref={workspace.screenRef}>
    <DeviceFrame userId={userId} resizable={resizable} width={size.width * workspace.displayScale} height={size.height * workspace.displayScale}>
      {children}
    </DeviceFrame>
  </div>;
}
