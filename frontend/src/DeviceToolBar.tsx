import type { ReactNode } from 'react';
import { Icon } from './icons';
import { t } from './i18n';
import './DeviceToolBar.css';

type Props = { className?: string; children: ReactNode };

export function DeviceToolBar({ className = '', children }: Props) {
  return <div className={'device-tool-bar ' + className}>{children}</div>;
}

export function DeviceToolSearch({ className = '', children }: Props) {
  return <div className={'device-tool-search ' + className}>
    <Icon name="search" size={16}/>{children}
  </div>;
}

export function LogPauseButton({ paused, disabled, onClick }: { paused: boolean; disabled?: boolean; onClick: () => void }) {
  const label = t(paused ? 'ui.a42aee58d60a' : 'ui.65530fd463ea');
  return <button type="button" className={'button outline log-control log-live' + (paused ? ' on' : '')}
    aria-pressed={paused} disabled={disabled} onClick={onClick} aria-label={label}
    title={t(paused ? 'ui.bc49b4d1e835' : 'ui.9770c63bcf89')}>
    <Icon name={paused ? 'play' : 'pause'} size={15}/><span>{label}</span>
  </button>;
}

export function LogWrapButton({ wrap, onClick }: { wrap: boolean; onClick: () => void }) {
  return <button type="button" className={'button outline log-control log-wrap' + (wrap ? ' on' : '')}
    onClick={onClick} aria-pressed={wrap} aria-label={t('ui.04120307c467')} title={t('ui.d775dff1fb8f')}>
    <Icon name="wrap" size={16}/>
  </button>;
}
