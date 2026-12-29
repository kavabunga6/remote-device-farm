import type { ReactNode } from 'react';
import { DeviceControl, DeviceControls } from './DeviceControls';
import { t } from './i18n';
import type { useSessionCapture } from './useSessionCapture';

const androidHardware = [
  ['volumeOff', 'ui.187b90793015', 164],
  ['plus', 'ui.d32a29ef600e', 24],
  ['minus', 'ui.e199c10f2526', 25],
  ['power', 'ui.ffe25dd2be73', 26],
] as const;

type Props = {
  onKey: (code: number) => void;
  canControl: boolean;
  textInput: ReactNode;
  audio: ReactNode;
  rotate?: { landscape: boolean; busy: boolean; onClick: () => void };
  network?: { proxyOnly?: boolean; unknown?: boolean; enabled: boolean; busy: boolean; onClick: () => void };
  upload?: { pending: boolean; disabled: boolean; onClick: () => void };
  capture: ReturnType<typeof useSessionCapture>;
  captureReady: boolean;
};

export function AndroidDeviceControls({ onKey, canControl, textInput, audio, rotate, network, upload, capture, captureReady }: Props) {
  const seconds = capture.elapsedSeconds;
  const recordingTime = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  return <DeviceControls
    disabled={!canControl}
    back={<DeviceControl icon="back" label={t('ui.1a9fb1f3cf8e')} onClick={() => onKey(4)} disabled={!canControl}/>}
    onHome={() => onKey(3)}
    afterHome={<DeviceControl icon="recent" label={t('ui.2d7ce9a5379c')} onClick={() => onKey(187)} disabled={!canControl}/>}
    rotate={rotate}
    textInput={textInput}
    audio={audio}
    recording={
      <DeviceControl icon={capture.recording ? 'stop' : 'recordScreen'} pending={capture.saving}
        title={t(capture.saving ? 'ui.8d839c3234cd' : capture.recording ? 'ui.ea0f675f3aab' : 'ui.c085454ef117')}
        label={t(capture.saving ? 'ui.8d839c3234cd' : capture.recording ? 'ui.29efbde7481a' : 'ui.4e087745e0a4')}
        aria-pressed={capture.recording} data-state={capture.recording ? 'recording' : undefined}
        onClick={capture.recording ? capture.stopRecording : capture.startRecording}
        disabled={capture.saving || (!capture.recording && (!captureReady || !capture.recordingSupported))}>
        {capture.recording && <span className="device-recording-time" dir="ltr" aria-hidden="true">{recordingTime}</span>}
      </DeviceControl>
    }
    screenshot={{ disabled: !captureReady || !capture.screenshotSupported, onClick: () => void capture.takeScreenshot() }}
    upload={upload && <DeviceControl icon="upload" pending={upload.pending} label={t('ui.f48012de6546')}
      title={t('ui.b59947f1458d')} onClick={upload.onClick} disabled={upload.disabled}/>}
    hardware={<>
      {network && <DeviceControl icon={network.unknown ? 'shield' : network.enabled ? 'wifi' : 'wifiOff'} aria-pressed={network.proxyOnly ? undefined : network.enabled} data-state={!network.unknown && network.enabled ? 'enabled' : undefined}
        label={network.proxyOnly ? t('androidProxy.title') : t(network.enabled ? 'ui.1866e096f838' : 'ui.fcfc99f6b5e8')}
        aria-haspopup={network.proxyOnly ? 'dialog' : undefined} onClick={network.onClick} disabled={network.busy}/>}
      {androidHardware.map(([icon, message, code]) =>
        <DeviceControl key={code} icon={icon} label={t(message)} onClick={() => onKey(code)} disabled={!canControl}/>)}
    </>}/>;
}
