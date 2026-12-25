import './ConsoleResize.css';
import { getLocale, t } from './i18n';
import { useMemo, type ReactNode } from 'react';
import { useWorkspaceDimension } from './useResizeGesture';
import type { useSessionWorkspace } from './useSessionWorkspace';

export function DeviceFrame({ userId, resizable, width, height, children }: {
  userId: string; resizable: boolean; width: number; height: number; children: ReactNode;
}) {
  const size = useWorkspaceDimension(`rdf-device-frame-percent:${encodeURIComponent(userId)}`, 100, 35, 100, resizable);
  const scale = resizable ? size.value / 100 : 1;
  const locale = getLocale();
  const dimensionLabel = useMemo(() => new Intl.NumberFormat(locale, { style: 'percent' }).format(scale), [locale, scale]);
  return <div className="session-device-frame" style={{ width: width * scale, height: height * scale }}>
    {children}
    {resizable && ['nw', 'ne', 'sw', 'se'].map(corner => <div key={corner} className="device-resize-handle" data-corner={corner}
      role="slider" tabIndex={corner === 'se' ? 0 : -1} aria-label={t('session.workspace.resizeDevice')}
      aria-valuemin={size.min} aria-valuemax={size.max} aria-valuenow={size.value} aria-valuetext={dimensionLabel}
      title={t('session.workspace.resizeDevice')}
      {...size.pointerHandlers(event => {
        const rect = event.currentTarget.parentElement!.getBoundingClientRect();
        const x = event.clientX, y = event.clientY;
        const dx = corner.endsWith('e') ? rect.width : -rect.width;
        const dy = corner.startsWith('s') ? rect.height : -rect.height;
        const factor = 2 * size.value / (dx * dx + dy * dy);
        return { start: size.value, offset: move => ((move.clientX - x) * dx + (move.clientY - y) * dy) * factor };
      })}
      onKeyDown={event => size.keyDown(event, size.value, 5, ['ArrowUp', 'ArrowRight'], ['ArrowDown', 'ArrowLeft'])}
    />)}
  </div>;
}

export function DevicePaneDivider({ workspace, dimension = 'width' }: {
  workspace: ReturnType<typeof useSessionWorkspace>; dimension?: 'width' | 'height';
}) {
  const width = dimension === 'width';
  return <div className={width ? 'console-width-handle' : 'console-height-handle'} role="separator" tabIndex={0}
    aria-orientation={width ? 'vertical' : 'horizontal'} aria-label={t(width ? 'ui.aad9553c58e7' : 'ui.61c0f7efe428')}
    title={t(width ? 'ui.84def31d6544' : 'ui.828ce3497805')} {...workspace.divider(dimension)}><span/></div>;
}
