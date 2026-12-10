import { createResourceAgentRuntime } from './resource-agent-runtime.mjs';

const validId = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const failure = code => Object.assign(new Error(code), { code });
const devtoolsAction = action => ['devtools-targets', 'devtools-open', 'devtools-send', 'devtools-close'].includes(action);
const mediaAction = action => ['stream-start', 'stream-stop', 'video-keyframe'].includes(action);
const stopMedia = (action, params) => action === 'stream-stop' || (action === 'stream-start' && params?.relayMedia === false);

export function createBrowserAgentRuntime(options) {
  const { provider, streams } = options;
  const protocol = {
    kind: 'browser', platform: 'web', controller: entry => entry.abort,
    actions: ['start', 'stop', 'kill', 'webdriver', 'browser-input', 'stream-start', 'stream-stop', 'video-keyframe',
      'devtools-targets', 'devtools-open', 'devtools-send', 'devtools-close'],
    timed: action => ['webdriver', 'browser-input'].includes(action) || devtoolsAction(action),
    independent: action => mediaAction(action) || devtoolsAction(action),
    priority: (action, params) => stopMedia(action, params) || action === 'devtools-close',
    messageBytes: ({ action, params }) => action === 'devtools-send' && typeof params?.data === 'string' ? Buffer.byteLength(params.data) : 0,
    cancelOnDisconnect: ['start', 'webdriver', 'browser-input'],
    stopSession: id => streams?.stop(id), stopAll: () => streams?.close(), closeChannels: () => provider.closeDevtools?.(),
    capabilities(activeSessions) {
      const video = streams && (provider.capabilities?.includes('video') || activeSessions.some(session =>
        session.ready && session.capabilities?.includes('video') && provider.sessions.get(session.sessionId)?.mediaEndpoint));
      const devtools = provider.capabilities?.includes('devtools') || activeSessions.some(session => session.ready && session.capabilities?.includes('devtools'));
      return ['webdriver', ...(video ? ['video'] : []), ...(devtools ? ['devtools'] : [])];
    },
    device(device, session, cleaning) {
      return { ...device, state: cleaning ? 'cleaning' : session ? 'busy' : 'free',
        reason: cleaning ? 'browser_cleanup_pending' : session?.preparing ? 'browser_startup_pending' : null };
    },
    async dispatch({ sessionId, action, deadlineAt, message, job }) {
      if (stopMedia(action, message.params)) {
        await streams?.stop(sessionId);
        return { stopped: true };
      }
      if (action === 'devtools-close') {
        if (!message.params || Object.keys(message.params).length !== 1 || !validId(message.params.channelId)) throw failure('browser_invalid_command');
        return provider.closeDevtoolsChannel?.(sessionId, message.params) ?? { closed: true };
      }
      const entry = provider.sessions.get(sessionId);
      if (!entry || entry.startupPending || entry.cleanupPending) throw failure('browser_session_unavailable');
      if (!entry.ready || entry.abort.signal.aborted) throw failure('browser_session_unavailable');
      if (mediaAction(action)) {
        if (!streams || !entry.mediaEndpoint || !entry.token) throw failure('browser_video_unavailable');
        if (action === 'video-keyframe') return streams.keyframe(sessionId);
        return streams.start(sessionId, { endpoint: entry.mediaEndpoint, resourceId: entry.token, signal: entry.abort.signal });
      }
      job.entry = entry;
      return provider.ops[action](entry, message.params ?? {}, { sessionId, deadlineAt });
    },
  };
  const runtime = createResourceAgentRuntime({ ...options, protocol });
  return Object.assign(runtime, { setMediaEmitter: handler => streams?.setEmitter(handler),
    setDevtoolsEmitter: handler => provider.setDevtoolsEmitter?.(handler), stopDevtools: protocol.closeChannels,
    stopMedia: protocol.stopAll });
}
