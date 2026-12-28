import { t } from './i18n';
import { SessionMenu } from './SessionMenu';
import { Icon } from './icons';
import { ActivityIndicator } from './ActivityIndicator';
import type { ConnectionMode, SessionAudioState, StreamMetrics, StreamStatus, StreamTransport } from './useSessionStream';
import type { NativeVideo, TransportOption } from './session-transport';
import './SessionMediaStatus.css';

type AudioProps = {
  mode?: ConnectionMode;
  audioTransport?: ConnectionMode | null;
  audioEnabled: boolean;
  audioState: SessionAudioState;
  audioNotice?: string;
  audioBusy?: boolean;
  audioPending?: boolean;
  onUnlockAudio?: () => void;
  onToggleAudio?: () => void;
};
type Props = AudioProps & {
  compact?: boolean;
  showAudio: boolean;
  status: StreamStatus;
  format: 'image' | 'video';
  transport?: StreamTransport;
  streamError?: string;
  rtcUnavailable?: string;
  nativeVideo?: NativeVideo;
  canSelectScrcpy?: boolean;
  onModeChange?: (mode: TransportOption) => void;
  onReconnect?: () => void;
  metrics?: StreamMetrics;
};
const audioLabels: Record<SessionAudioState, string> = {
  get disabled() { return t('ui.2a9dc2437cd8'); }, get connecting() { return t('ui.ba0c00b1a3f2'); }, get waiting() { return t('ui.7109ee75aab8'); },
  get unlock() { return t('ui.176288e012a0'); }, get receiving() { return t('ui.24c10d415fb7'); }, get unavailable() { return t('ui.0c30ab349215'); },
  get silent() { return t('sessionAudio.silence'); },
};
const audioDetails: Record<SessionAudioState, string> = {
  get disabled() { return t('ui.2c8e6c5b13db'); },
  get connecting() { return t('ui.197980b43eca'); },
  get waiting() { return t('ui.72ba84e06286'); },
  get unlock() { return t('ui.6e41e2d90e82'); },
  get receiving() { return t('ui.6c01357d0c95'); },
  get unavailable() { return t('ui.8b08da0887fc'); },
  get silent() { return t('sessionAudio.silenceDetail'); },
};

/** The headphones control browser playback independently of Android media volume. */
export function SessionAudioControl({ rail = false, mode, audioTransport, audioEnabled, audioState, audioNotice, audioBusy, audioPending, onUnlockAudio, onToggleAudio }: AudioProps & { rail?: boolean }) {
  const state = audioEnabled ? audioState === 'disabled' ? 'connecting' : audioState : 'disabled';
  const unlock = state === 'unlock' && onUnlockAudio;
  const action = unlock || onToggleAudio;
  const actionLabel = unlock ? t('ui.e94b876c3606') : audioEnabled ? t('ui.3a8735ac215d') : t('ui.249482ec7bb9');
  const fallback = mode === 'webrtc' && audioTransport === 'websocket' && audioEnabled;
  const label = fallback && (state === 'receiving' || state === 'waiting') ? t('ui.e1be5d71d4c7') : audioLabels[state];
  const detail = [audioDetails[state], fallback ? t('ui.2b65c50dff39') : '', audioNotice].filter(Boolean).join(' ');
  const off = state === 'disabled' || state === 'unavailable';
  const icon = rail ? off ? 'headphonesOff' : 'headphones' : off ? 'volumeOff' : 'volume';
  const contents = <>{state === 'connecting' || audioPending ? <ActivityIndicator /> : <Icon name={icon} size={rail ? 20 : 15} />}<span className={rail ? 'sr-only' : undefined}>{label}</span></>;
  const props = {
    className: rail ? 'device-control device-audio' : 'session-badge session-media-badge session-media-audio',
    'data-media': 'audio', 'data-state': state, title: rail && action ? `${actionLabel}\n${detail}` : detail,
  };
  return action ? <button type="button" {...props} data-audio-control="" aria-label={actionLabel}
    aria-description={label} aria-pressed={unlock ? undefined : audioEnabled} onClick={action} disabled={audioBusy}>{contents}</button>
    : <span {...props} role="status" aria-label={rail ? label : undefined}>{contents}</span>;
}

export function sessionVideoDescription({ status, transport, format }: Pick<Props, 'status' | 'transport' | 'format'>) {
  if (status !== 'live') return t('ui.bd3e94ec1557');
  if (transport === 'native') return t('sessionVideo.native');
  if (transport === 'nvenc') return socketSourceLabel(transport);
  if (transport === 'webrtc') return t('ui.cffd062854c1');
  return format === 'video' ? t('technical.webSocketScrcpy') : t('ui.3dce224a18f5');
}

function videoStatus(status: Props['status'], transport: NonNullable<StreamTransport>, compact: boolean) {
  switch (status) {
    case 'connecting': return { label: t('ui.2b0e3fa2e835'), detail: t('ui.3020ac4bc180') };
    case 'unsupported': return { label: t('ui.3a6ec360f375'), detail: t('ui.a435e4c18cb1') };
    case 'disconnected': return { label: t('ui.1cdbd38b277f'), detail: t('ui.ec863f600ac1') };
  }
  switch (transport) {
    case 'native': return { label: compact ? t('technical.vp8') : t('sessionVideo.native'), detail: t('sessionVideo.nativeDetail') };
    case 'webrtc': return { label: t('ui.cffd062854c1'), detail: t('ui.6078d009cc30') };
    case 'nvenc': return { label: transport.toUpperCase(), detail: socketSourceLabel(transport) };
    case 'scrcpy': return { label: transport, detail: t('ui.d2ba013e5891') };
    case 'mjpeg': return { label: transport.toUpperCase(), detail: t('ui.5dc4e9d9a2ae') };
    case 'images': return { label: t('ui.57ea1e1aa7d9'), detail: t('ui.766ed39cb87f') };
  }
}

function socketSourceLabel(native: NativeVideo, transport?: StreamTransport) {
  const socket = t('ui.2adc1280d346');
  if (native === 'nvenc') return native.toUpperCase() + ' · ' + socket;
  if (native) return t('technical.vp8') + ' · ' + socket;
  if (transport === 'images') return t('ui.3dce224a18f5');
  if (transport === 'mjpeg') return socket + ' · ' + transport.toUpperCase();
  return transport ? t('technical.webSocketScrcpy') : socket;
}

/** The header reports transport and playback, and offers playback controls in tools-only mode. */
export function SessionMediaStatus({ compact, showAudio, status, format, transport, streamError, mode = 'websocket', rtcUnavailable, nativeVideo = null, canSelectScrcpy, onModeChange, onReconnect, metrics, ...audio }: Props) {
  const { label: videoLabel, detail } = videoStatus(status, transport ?? (format === 'video' ? 'scrcpy' : 'images'), Boolean(compact));
  const videoDetail = status !== 'live' ? streamError || detail : metrics?.fps === 0 ? t('sessionVideo.noFrames') : detail;
  const snapshots = !nativeVideo && (transport === 'images' || transport === 'mjpeg');
  const waiting = snapshots && status === 'live' && t('agent.webrtc.waitForStream');
  return <div className="session-media-status" role="group" aria-label={t('ui.8c04e6b7ad8e')}>
    {onModeChange ? <SessionMenu className="session-badge session-media-badge" label={t('ui.a9ce28442aea')} text={videoLabel}
      media={{ status, title: t('copy.SessionMediaStatus.26e06348', { p0: videoDetail }) }} closeOnSelect={false}>
      <div className="session-transport-popover">
        <label htmlFor="session-transport">{t('ui.bfa2b3807818')}</label>
        <select id="session-transport" value={mode} aria-describedby={rtcUnavailable ? 'rtc-unavailable' : undefined}
          onChange={event => onModeChange(event.target.value as TransportOption)}>
          {(nativeVideo || snapshots) && <option value="scrcpy" disabled={!nativeVideo || !canSelectScrcpy}>{t('technical.webSocketScrcpy')}</option>}
          <option value="websocket">{socketSourceLabel(nativeVideo, transport)}</option>
          <option value="webrtc" disabled={Boolean(rtcUnavailable)}>{t('ui.cffd062854c1')}</option>
        </select>
        {rtcUnavailable && <small id="rtc-unavailable" aria-live="polite">{rtcUnavailable}</small>}
        <p role="status">{videoDetail}{waiting && waiting !== rtcUnavailable && <> {waiting}</>}</p>
        <dl>
          <div><dt>{t('ui.1bdef5526ac9')}</dt><dd>{metrics?.rttMs == null ? '—' : t('copy.SessionMediaStatus.74fb1d19', { p0: Math.round(metrics.rttMs) })}</dd></div>
          <div><dt>{t('ui.77986dd22b95')}</dt><dd>{metrics?.fps == null ? '—' : t('copy.SessionMediaStatus.b2a995a0', { p0: metrics.fps })}</dd></div>
          {mode === 'webrtc' && <><div><dt>{t('ui.c4003078c9fa')}</dt><dd>{metrics?.iceRttMs == null ? '—' : t('copy.SessionMediaStatus.74fb1d19', { p0: Math.round(metrics.iceRttMs) })}</dd></div><div><dt>{t('ui.bd6c2f1e576a')}</dt><dd>{metrics?.packetsLost ?? '—'}</dd></div></>}
        </dl>
        <small>{t('ui.f6621fd37f49')}</small>
        {onReconnect && <button type="button" className="button subtle stream-reconnect" onClick={onReconnect}><Icon name="refresh" size={16}/>{t('ui.2de34a1774f6')}</button>}
      </div>
    </SessionMenu> : <span className="session-badge session-media-badge" data-media="video" data-state={status} title={videoDetail} role="status">{status === 'connecting' ? <ActivityIndicator /> : <Icon name={status === 'live' ? 'play' : 'alert'} size={15}/>}<span>{videoLabel}</span></span>}
    {showAudio && <SessionAudioControl {...audio} mode={mode} />}
  </div>;
}
