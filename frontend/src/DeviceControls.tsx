import { useId, useMemo, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { ActivityIndicator } from './ActivityIndicator';
import { Icon, type IconName } from './icons';
import { getDirection, t } from './i18n';
import { bindHorizontalWheel } from './horizontal-wheel';

type ControlProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: IconName;
  label: string;
  pending?: boolean;
};

const positions = ['auto', 'top', 'right', 'bottom', 'left'] as const;
type ControlsPosition = typeof positions[number];
type ControlsEdge = Exclude<ControlsPosition, 'auto'>;

function readPosition(key: string): ControlsPosition {
  try {
    const value = localStorage.getItem(key);
    return positions.find(position => position === value) ?? 'auto';
  } catch { return 'auto'; }
}

export function useDeviceControlsPosition(userId: string, scope: string, automatic: ControlsEdge) {
  const key = `rdf-device-controls:${encodeURIComponent(userId)}:${encodeURIComponent(scope)}`;
  const saved = useMemo(() => readPosition(key), [key]);
  const [selection, setSelection] = useState<{ key: string; position: ControlsPosition }>();
  const position = selection?.key === key ? selection.position : saved;

  const select = (next: ControlsPosition) => {
    setSelection({ key, position: next });
    try {
      if (next === 'auto') localStorage.removeItem(key);
      else localStorage.setItem(key, next);
    } catch { /* The current session can still use the selection. */ }
  };

  return { edge: position === 'auto' ? automatic : position, position, select };
}

function ControlsPositionMenu({ position, select }: Pick<ReturnType<typeof useDeviceControlsPosition>, 'position' | 'select'>) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const label = t('device.controls.position');
  return <>
    <DeviceControl icon="sliders" label={label} aria-haspopup="dialog" popoverTarget={id} />
    <div ref={panel} id={id} className="device-controls-position" popover="auto" role="dialog" dir={getDirection()}
      aria-labelledby={id + '-title'} onToggle={event => {
        if (event.newState === 'open') event.currentTarget.querySelector<HTMLElement>('[aria-pressed=true]')?.focus({ preventScroll: true });
      }}>
      <h2 id={id + '-title'}>{label}</h2>
      {positions.map(option => <button key={option} type="button" aria-pressed={position === option} onClick={() => {
        panel.current?.hidePopover();
        select(option);
      }}>
        <span>{t(`device.controls.position.${option}`)}</span>
        {position === option && <Icon name="check" size={16} />}
      </button>)}
    </div>
  </>;
}

export function DeviceControl({ icon, label, pending, children, title = label, ...props }: ControlProps) {
  return <button type="button" className="device-control" aria-label={label} title={title} {...props}>
    {pending ? <ActivityIndicator /> : <Icon name={icon} />}{children}
  </button>;
}

export function DeviceControlRail({ placement, children }: {
  placement: ReturnType<typeof useDeviceControlsPosition>; children: ReactNode;
}) {
  const horizontal = placement.edge === 'top' || placement.edge === 'bottom';
  return <div className="device-controls" dir={getDirection()} role="group" aria-label={t('device.controls')}
    ref={horizontal ? bindHorizontalWheel : undefined}>
    <div className="control-group control-group-layout">
      <ControlsPositionMenu {...placement} />
    </div>
    {children}
  </div>;
}

type DeviceControlsProps = {
  onHome?: () => void;
  disabled?: boolean;
  back?: ReactNode;
  afterHome?: ReactNode;
  rotate?: { landscape?: boolean; busy: boolean; onClick: () => void };
  textInput?: ReactNode;
  audio?: ReactNode;
  recording?: ReactNode;
  screenshot?: { disabled: boolean; onClick: () => void } | { href: string; download: string };
  upload?: ReactNode;
  hardware?: ReactNode;
};

/** The adapters provide actions. Group order, labels and separators belong to the device UI. */
export function DeviceControls({ onHome, disabled, back, afterHome, rotate, textInput, audio, recording, screenshot, upload, hardware }: DeviceControlsProps) {
  return <>
    {onHome && <div className="control-group">
      {back}
      <DeviceControl icon="home" label={t('ui.f6e01d413ff6')} disabled={disabled} onClick={onHome}/>
      {afterHome}
      {rotate && <DeviceControl icon="rotate" label={t('ui.4bfe24c8f020')} aria-pressed={rotate.landscape}
        data-state={rotate.landscape ? 'enabled' : undefined} disabled={rotate.busy} onClick={rotate.onClick}/>}
      {textInput}
    </div>}
    {(audio || recording || screenshot || upload) && <div className="control-group">
      {audio}
      {recording}
      {screenshot && ('href' in screenshot
        ? <a className="device-control" aria-label={t('mcp.screenshot.title')} title={t('mcp.screenshot.title')} {...screenshot}><Icon name="camera"/></a>
        : <DeviceControl icon="camera" label={t('ui.02ea85d55701')} {...screenshot}/>)}
      {upload}
    </div>}
    {hardware && <div className="control-group">{hardware}</div>}
  </>;
}
